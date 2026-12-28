import type { APIRequestContext, APIResponse } from '@playwright/test'
import { withPrisma } from './db'

/**
 * Waits for a course's background jobs: files read, topics found, study content written. Each ends when what the jobs
 * should leave behind is there and none is still running. It fails at once, naming the job, when one has failed for good
 * (`failed` is final: an attempt that will be repeated goes back to `pending`), and never outlasts its time.
 */

export type Json = Record<string, any>

/** The body of an answer that must be a success. */
export async function json(response: APIResponse, what: string): Promise<Json> {
  if (!response.ok()) throw new Error(`${what}: HTTP ${response.status()} ${(await response.text()).slice(0, 300)}`)
  const text = await response.text()
  return text ? JSON.parse(text) : {}
}

type Step<T> = { value: T } | { waiting: string }

/**
 * Asks `check` until it has a value. `left` is the time that remains, for the calls it makes; a call that hangs all the
 * same is given up on when the time is over. The error says what was still missing at the last look.
 */
async function waitUntil<T>(what: string, timeoutMs: number, check: (left: number) => Promise<Step<T>>, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let waiting = 'nothing answered'
  const late = () => new Error(`${what}: not done after ${Math.round(timeoutMs / 1000)} s (${waiting})`)
  for (;;) {
    let timer: NodeJS.Timeout | undefined
    const timeUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(late()), Math.max(0, deadline - Date.now()))
    })
    try {
      const step = await Promise.race([check(Math.max(1, deadline - Date.now())), timeUp])
      if ('value' in step) return step.value
      waiting = step.waiting
    } catch (error) {
      // A call that ran out of the time it was given says less than what the wait was for.
      throw Date.now() >= deadline ? late() : error
    } finally {
      clearTimeout(timer)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

type Job = { id: string; jobType: string; status: string; stage: string | null; errorCode: string | null; errorMessage: string | null; targetKey: string | null }

const describe = (job: Job) => `${job.jobType} job ${job.id} (${job.targetKey ?? 'no target'})`

const readJobs = (courseId: string, types: string[], left: number): Promise<Job[]> =>
  withPrisma(
    (prisma) =>
      prisma.processingJob.findMany({
        where: { projectId: courseId, jobType: { in: types } },
        select: { id: true, jobType: true, status: true, stage: true, errorCode: true, errorMessage: true, targetKey: true },
        orderBy: { createdAt: 'asc' },
      }),
    left
  )

/** The course's jobs that failed before this run, which a course that is used again may have. Its waits leave them out. */
export const failedJobs = async (courseId: string): Promise<ReadonlySet<string>> =>
  new Set(
    (await withPrisma((prisma) => prisma.processingJob.findMany({ where: { projectId: courseId, status: 'failed' }, select: { id: true } }))).map((job) => job.id)
  )

type Options = { timeoutMs?: number; earlierFailures?: ReadonlySet<string> }

/** The jobs of these types that are still running. Throws when one has failed, with every failed job in the message. */
async function runningJobs(courseId: string, types: string[], left: number, earlierFailures: ReadonlySet<string> = new Set()): Promise<Job[]> {
  const jobs = await readJobs(courseId, types, left)
  const failed = jobs.filter((job) => job.status === 'failed' && !earlierFailures.has(job.id))
  if (failed.length > 0) throw new Error(failed.map((job) => `${describe(job)} failed: ${job.errorCode} ${job.errorMessage}`).join('\n'))
  return jobs.filter((job) => job.status === 'pending' || job.status === 'processing')
}

const listed = (jobs: Job[]) => jobs.map((job) => `${describe(job)} is ${job.status}${job.stage ? `, ${job.stage}` : ''}`).join('; ') || 'no job is running'

/** Waits until the course has `count` files and every one was read and accepted. */
export async function waitForFiles(api: APIRequestContext, courseId: string, count: number, { timeoutMs = 120_000, earlierFailures }: Options = {}) {
  await waitUntil(`the files of course ${courseId}`, timeoutMs, async (timeout) => {
    const running = await runningJobs(courseId, ['validate_material'], timeout, earlierFailures)
    const files = (await json(await api.get(`/api/projects/${courseId}/materials`, { timeout }), 'materials')).materials as Json[]
    const refused = files.filter((file) => file.validationStatus === 'invalid')
    if (refused.length > 0) throw new Error(refused.map((file) => `${file.filename} was refused: ${file.validationNotes}`).join('\n'))
    const valid = files.filter((file) => file.validationStatus === 'valid').length
    return valid === files.length && valid >= count ? { value: true } : { waiting: `${valid} of ${count} files are valid; ${listed(running)}` }
  })
}

/**
 * Waits until the course's topics are found and the job that found them is done: the job stores the topics first and then
 * marks the ones on past exams, and Confirm is refused (409) until it has ended. Topic finding starts by itself once the
 * last file is chunked. With `start` it is asked for when it did not.
 */
export async function waitForTopics(api: APIRequestContext, courseId: string, { timeoutMs = 120_000, earlierFailures, start = false }: Options & { start?: boolean } = {}) {
  // Looked at every 3 seconds only: between two jobs none is running, and asking then could start a second extraction.
  let askAt = Date.now() + 3000
  await waitUntil(`the topics of course ${courseId}`, timeoutMs, async (timeout) => {
    // The topics first: read after the jobs, they could be there while the job that began in between still marks them.
    const found = ((await json(await api.get(`/api/projects/${courseId}/topics`, { timeout }), 'topics')).topics as Json[]).length
    const running = await runningJobs(courseId, ['validate_material', 'chunk_material', 'extract_topics'], timeout, earlierFailures)
    if (found > 0 && !running.some((job) => job.jobType === 'extract_topics')) return { value: true }
    if (start && found === 0 && running.length === 0 && Date.now() >= askAt) {
      askAt = Date.now() + 3000
      const response = await api.post(`/api/projects/${courseId}/extract-topics`, { timeout })
      // The one refusal that waiting helps: the files are valid and not chunked yet. Every other one is an error.
      const notYet = response.status() === 409 && /still being processed/.test(await response.text())
      if (!notYet) await json(response, 'extract topics')
    }
    return { waiting: `${found} topics; ${listed(running)}` }
  })
}

const STUDY_TYPES = ['section_notes', 'solved_examples', 'interactive_examples', 'topic_quiz']
/** A job's follow-up jobs are created within moments of its end. None for this long means that no more will come. */
const CHAIN_GAP_MS = 20_000

/** Waits until every confirmed topic of the course has all its study content: concepts, warm-up, notes, both example sets and quiz. */
export async function waitForContent(courseId: string, { timeoutMs = 600_000, earlierFailures }: Options = {}) {
  let idleSince: number | null = null
  await waitUntil(`the study content of course ${courseId}`, timeoutMs, async (left) => {
    const topics = await withPrisma(
      (prisma) =>
        prisma.topic.findMany({
          where: { projectId: courseId, userConfirmed: true },
          select: {
            name: true,
            content: { select: { contentType: true } },
            concepts: { where: { status: 'active' }, select: { id: true }, take: 1 },
            topicQuizzes: { where: { kind: 'warmup' }, select: { id: true }, take: 1 },
          },
        }),
      left
    )
    const missing = topics.flatMap((topic) => {
      const present = new Set(topic.content.map((item) => item.contentType))
      if (topic.concepts.length > 0) present.add('concepts')
      if (topic.topicQuizzes.length > 0) present.add('warmup')
      return ['concepts', 'warmup', ...STUDY_TYPES].filter((type) => !present.has(type)).map((type) => `${type} of ${topic.name}`)
    })
    const running = await runningJobs(courseId, ['generate_content'], left, earlierFailures)
    if (topics.length > 0 && missing.length === 0 && running.length === 0) return { value: true }
    const waiting = `missing: ${missing.join(', ') || 'nothing'}; ${listed(running)}`
    idleSince = running.length > 0 ? null : (idleSince ?? Date.now())
    if (idleSince !== null && Date.now() - idleSince > CHAIN_GAP_MS) throw new Error(`the study content of course ${courseId} stopped being written (${waiting})`)
    return { waiting }
  })
}

/** Waits for one job to complete, and returns it. */
export async function waitForJob(api: APIRequestContext, jobId: string, what: string, timeoutMs = 300_000): Promise<Json> {
  return waitUntil<Json>(`${what}, job ${jobId}`, timeoutMs, async (timeout) => {
    const job = await json(await api.get(`/api/jobs/${jobId}`, { timeout }), what)
    if (job.status === 'failed') throw new Error(`${what} failed: job ${jobId} ${job.errorCode}`)
    return job.status === 'completed' ? { value: job } : { waiting: `it is ${job.status}${job.stage ? `, ${job.stage}` : ''}` }
  })
}
