/**
 * Dispatch jobs to the AI service: each job is posted to AI_SERVICE_URL with the internal
 * token, in the background (or inline for the job types in DIRECT_INLINE_JOB_TYPES), and
 * retried on network errors and 5xx answers. A job that is never delivered is marked failed;
 * one that is delivered but never claimed is picked up by the AI service's reaper.
 */

import { aiServiceHeaders } from '@/lib/ai-service/headers'
import { aiMessage } from '@/lib/ai/messages'
import { isTestLoginEnabled } from '@/lib/auth/test-login'
import { logServerError } from '@/lib/ops/log'
import { retryDelayMs } from './retry-delay'
import { undeliveredWhere } from './undelivered'

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000'
const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(String(value || ''), 10)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  return fallback
}
const DIRECT_TASK_TIMEOUT_MS = parsePositiveInt(process.env.DIRECT_TASK_TIMEOUT_MS, 10 * 60 * 1000)
const DIRECT_TASK_MAX_RETRIES = parsePositiveInt(process.env.DIRECT_TASK_MAX_RETRIES, 3)
const INLINE_DIRECT_JOB_TYPES = new Set(
  String(process.env.DIRECT_INLINE_JOB_TYPES || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
)

export interface TaskPayload {
  jobId: string
  jobType: string
  data: Record<string, any>
}

/**
 * A job that could not be handed to the AI service. The message is fixed text, never the answer's body or a
 * fetch error's words (which can carry what the AI service echoed): those are logged by class and code only.
 */
export class TaskEnqueueError extends Error {
  retryable: boolean
  status?: number
  /** The Retry-After header of the answer, when the AI service sent one. */
  retryAfter?: string | null

  constructor(message: string, retryable = true, status?: number, retryAfter?: string | null) {
    super(message)
    this.name = 'TaskEnqueueError'
    this.retryable = retryable
    this.status = status
    this.retryAfter = retryAfter
  }
}

/** Any failure of the call as a TaskEnqueueError; one that is not already one is logged by class and code, then fixed text. */
function toEnqueueError(error: unknown): TaskEnqueueError {
  if (error instanceof TaskEnqueueError) return error
  logServerError('ai-service call', error)
  return new TaskEnqueueError('The AI service could not be reached', true)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The AI service answers 200 for finished jobs and for jobs it skipped as already handled
// ({"status": "skipped"}), 400 for failures a retry cannot fix (missing or rejected API
// key, no credit, no source material, over the daily budget) and 5xx for transient ones: a rate
// limited or overloaded model answers 503 with a Retry-After, which the next attempt waits for.
// Only transient failures are worth another call: network errors and 5xx.
function isTransientTaskFailure(status: number): boolean {
  return status >= 500
}

/**
 * Test only. With E2E_HOLD_DIR set (scripts/e2e-stack.sh sets it), a spec can keep the app's own job from being sent while
 * it looks at it: when the file <dir>/<jobType>.hold exists as a job is about to go, the request is written to
 * <dir>/<jobId>.request.json and the job waits until <dir>/<jobId>.release exists. Without the variable this does nothing,
 * and it does nothing on any site where the test sign-in is not allowed (a real deployment), whatever the variable says.
 */
async function holdForSpec(endpoint: string, payload: TaskPayload): Promise<void> {
  const dir = process.env.E2E_HOLD_DIR
  if (!dir || !isTestLoginEnabled(process.env)) return
  const { access, rename, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const exists = (name: string) => access(join(dir, name)).then(() => true, () => false)
  if (!(await exists(`${payload.jobType}.hold`))) return
  // Under its name only once it is whole: the spec may be reading the folder at this moment.
  const request = join(dir, `${payload.jobId}.request.json`)
  await writeFile(`${request}.part`, JSON.stringify({ endpoint, payload }))
  await rename(`${request}.part`, request)
  while (!(await exists(`${payload.jobId}.release`))) await sleep(50)
}

async function callAiServiceWithRetry(endpoint: string, payload: TaskPayload): Promise<void> {
  await holdForSpec(endpoint, payload)
  let attempt = 0
  let lastError: TaskEnqueueError | null = null

  while (attempt < DIRECT_TASK_MAX_RETRIES) {
    attempt += 1
    try {
      const response = await fetch(`${AI_SERVICE_URL}${endpoint}`, {
        method: 'POST',
        headers: aiServiceHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(DIRECT_TASK_TIMEOUT_MS),
      })

      if (!response.ok) {
        const retryable = isTransientTaskFailure(response.status)
        throw new TaskEnqueueError(
          `Task execution failed (${response.status})`,
          retryable,
          response.status,
          response.headers.get('retry-after')
        )
      }
      return
    } catch (error) {
      const normalized = toEnqueueError(error)
      lastError = normalized

      if (!normalized.retryable || attempt >= DIRECT_TASK_MAX_RETRIES) {
        break
      }

      await sleep(retryDelayMs(attempt, normalized.retryAfter, Math.floor(Math.random() * 120)))
    }
  }

  throw lastError || new TaskEnqueueError('Unknown task enqueue failure')
}

type JobFailureStore = {
  processingJob: { updateMany: (args: { where: object; data: object }) => Promise<unknown> }
}

/** Exported for its test; `store` defaults to the real database. */
export async function markJobFailed(
  payload: TaskPayload,
  error: TaskEnqueueError,
  store?: JobFailureStore
): Promise<void> {
  // A stored quiz is the student's work and its job is made to wait: when the AI service cannot be
  // reached right now, the job stays pending and never started, and the AI service's reaper sends it
  // once it is back (and fails it, retryable, only after its re-dispatch limit).
  if (payload.jobType === 'grade_quiz' && error.retryable) return
  const errorCode = error.retryable ? 'ENQUEUE_FAILED' : 'ENQUEUE_PERMANENT'
  try {
    const prisma = store ?? (await import('@/lib/db/prisma')).prisma
    // Only a job no handler has touched (see ./undelivered): a job waiting for its retry, or one
    // whose worker died, is the AI service reaper's to send again.
    await prisma.processingJob.updateMany({
      where: undeliveredWhere(payload.jobId),
      data: {
        status: 'failed',
        errorCode,
        // The code and its public text; the error's own message stays out of the row (SEC-L3).
        errorMessage: aiMessage(errorCode).text,
        retryable: error.retryable,
        completedAt: new Date(),
      },
    })
  } catch (dbError) {
    logServerError('persist enqueue failure', dbError, { jobId: payload.jobId })
  }
}

async function dispatchDirectTask(endpoint: string, payload: TaskPayload): Promise<void> {
  try {
    await callAiServiceWithRetry(endpoint, payload)
  } catch (error) {
    const normalized = toEnqueueError(error)
    logServerError('background task dispatch', normalized, { jobId: payload.jobId, status: normalized.status })
    await markJobFailed(payload, normalized)
  }
}

async function runInlineDirectTask(endpoint: string, payload: TaskPayload): Promise<void> {
  try {
    await callAiServiceWithRetry(endpoint, payload)
  } catch (error) {
    const normalized = toEnqueueError(error)
    await markJobFailed(payload, normalized)
    throw normalized
  }
}

if (INLINE_DIRECT_JOB_TYPES.size > 0) {
  logServerError('Dev: inline direct tasks enabled', undefined, { types: Array.from(INLINE_DIRECT_JOB_TYPES).join(',') })
}

/**
 * Send a job to the AI service
 * @param endpoint - AI service endpoint (e.g., /jobs/validate-material)
 * @param payload - Task payload
 * @returns Task name
 */
export async function enqueueTask(
  endpoint: string,
  payload: TaskPayload
): Promise<string> {
  if (INLINE_DIRECT_JOB_TYPES.has(payload.jobType)) {
    // For user-driven short tasks, run inline in direct mode to reduce queue lag.
    console.log(`[DEV] Running inline task ${payload.jobType} (${payload.jobId})`)
    await runInlineDirectTask(endpoint, payload)
  } else {
    // Heavy/background tasks remain non-blocking.
    console.log(`[DEV] Enqueueing background task ${payload.jobType} (${payload.jobId})`)
    queueMicrotask(() => {
      void dispatchDirectTask(endpoint, payload)
    })
  }

  return `dev-task-${payload.jobId}`
}

/**
 * Enqueue a material validation job
 * @param jobId - Processing job ID
 * @param materialId - Material ID to validate
 * @returns Task name
 */
export async function enqueueValidationJob(
  jobId: string,
  materialId: string
): Promise<string> {
  return enqueueTask('/jobs/validate-material', {
    jobId,
    jobType: 'validate_material',
    data: { materialId },
  })
}

/**
 * Enqueue a topic extraction job
 * @param jobId - Processing job ID
 * @param projectId - Project ID
 * @returns Task name
 */
export async function enqueueTopicExtractionJob(
  jobId: string,
  projectId: string
): Promise<string> {
  return enqueueTask('/jobs/extract-topics', {
    jobId,
    jobType: 'extract_topics',
    data: { projectId },
  })
}

/**
 * Enqueue a content generation job
 * @param jobId - Processing job ID
 * @param topicId - Topic ID
 * @param contentType - Type of content to generate
 * @param preferences - Generation preferences
 * @returns Task name
 */
export async function enqueueContentGenerationJob(
  jobId: string,
  topicId: string,
  contentType: string,
  preferences: Record<string, any>
): Promise<string> {
  return enqueueTask('/jobs/generate-content', {
    jobId,
    jobType: 'generate_content',
    data: { topicId, contentType, preferences },
  })
}

/**
 * Enqueue a review-item job: new items for the concepts of one topic that a review session lacks.
 * @param jobId - Processing job ID
 * @param topicId - Topic ID
 * @param requests - The concepts needing an item, each group with the mode and difficulty wanted
 * @returns Task name
 */
export async function enqueueReviewItemsJob(
  jobId: string,
  topicId: string,
  requests: { conceptIds: string[]; mode: string; difficulty: string }[]
): Promise<string> {
  return enqueueTask('/jobs/generate-review-items', {
    jobId,
    jobType: 'generate_review_items',
    data: { topicId, requests },
  })
}

/**
 * Enqueue a gap-explainer job: short explanations of what one recall attempt missed.
 * @param jobId - Processing job ID
 * @param attemptId - The recall attempt
 * @returns Task name
 */
export async function enqueueGapExplainerJob(jobId: string, attemptId: string): Promise<string> {
  return enqueueTask('/jobs/gap-explainer', {
    jobId,
    jobType: 'gap_explainer',
    data: { attemptId },
  })
}

/**
 * Enqueue an exam grading job. The AI service loads the questions and answers from the
 * submission, so the task body stays small.
 * @param jobId - Processing job ID
 * @param submissionId - Exam submission ID
 * @param examId - Exam ID
 * @returns Task name
 */
export async function enqueueExamGradingJob(
  jobId: string,
  submissionId: string,
  examId: string
): Promise<string> {
  return enqueueTask('/jobs/grade-exam', {
    jobId,
    jobType: 'grade_exam',
    data: { submissionId, examId },
  })
}

/**
 * Enqueue the grading of a topic quiz that was submitted while the AI could not run. The AI
 * service loads the questions and answers from the submission.
 */
export async function enqueueQuizGradingJob(jobId: string, submissionId: string): Promise<string> {
  return enqueueTask('/jobs/grade-quiz', {
    jobId,
    jobType: 'grade_quiz',
    data: { submissionId },
  })
}
