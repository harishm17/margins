/**
 * "Ask about my working" on a practice step (spec §5.6, §6.1, §6.2).
 * GET  /api/topics/[topicId]/practice-tutor?problemId&stepIndex - where the step's conversation stands.
 * POST /api/topics/[topicId]/practice-tutor - one submission, one event on the step's hint ladder:
 *   a checked answer, "I don't know", an opened hint, a question about the student's working, "What is this
 *   asking?", "Show me a worked example" or "Show answer". Only the worked example and the two questions call the AI
 *   service (20 a minute per user). Connect, Structure, the worked example and Show answer need one attempt on the step:
 *   without it the answer is 409 ATTEMPT_FIRST (spec 18.4). A request about a run of the problem that was started over since is
 *   refused with 409 PRACTICE_MOVED and the row as it is now. When the tutor cannot answer, the state is left as it was and
 *   the body says why (error.details.code). A miss comes back with what to read next (`help`).
 *   A request that accepts application/x-ndjson gets the tutor's reply sentence by sentence once the first one is ready: `sentence`
 *   events, then `done` with the JSON body above or `error` with its status and code. Before the first sentence it is the JSON answer.
 *   PRACTICE_TUTOR_STREAM=false is the off switch: every request gets the JSON answer, from the same tutor code read to its end.
 */

import { logServerError } from '@/lib/ops/log'
import { readJson } from '@/lib/api/read-json'
import { ownedTopic } from '@/server/owned'
import { withClientSignal } from '@/lib/ai-service/client-signal'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/get-session'
import { prisma } from '@/lib/db/prisma'
import { TutorUnavailableError } from '@/lib/ai-service/tutor'
import { studentTimeZone } from '@/lib/learning/student-time-zone'
import { readPracticeTutorState, runPracticeTutor, type PracticeTutorResult } from '@/lib/tutor/practice-tutor'
import { streamAfterFirstSentence } from '@/lib/tutor/practice-stream'
import { createRateLimiter } from '@/lib/api/rate-limit'
import { tutorFailure } from '@/lib/api/tutor-failure'
import {
  ApiErrorCode,
  apiError,
  apiInternal,
  apiInvalidInput,
  apiNotFound,
  apiUnauthorized,
  isUnauthorizedError,
  zodDetails,
} from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

// A model call, and often two.
const tutorLimiter = createRateLimiter({ name: 'practice-tutor', limit: 20, windowMs: 60_000 })

const bodySchema = z.object({
  // Empty from a page opened before problems had ids: it is answered as a problem that is gone, and works again once reloaded.
  problemId: z.string().max(100).default(''),
  // Needed when the id is a position: the problem there may have been replaced (`namedProblem`).
  problemTitle: z.string().max(2000).optional(),
  stepIndex: z.number().int().min(0).max(200),
  // The row and the run the page shows. Absent from a page opened before rows had versions, and while the page's own save is on its way.
  version: z.number().int().min(0).optional(),
  run: z.string().max(100).optional(),
  event: z.enum(['check', 'hint', 'ask', 'clarify', 'show_worked', 'dont_know', 'reveal']),
  answer: z.string().max(2000).optional(),
  hintIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  working: z.string().max(4000).optional(),
  message: z.string().max(4000).optional(),
  attempts: z.array(z.string().max(2000)).max(20).optional(),
  missKind: z.enum(['cue_miss', 'discrimination', 'execution', 'careless', 'misconception']).optional(),
})

const CALLS_THE_TUTOR = new Set(['ask', 'clarify', 'show_worked'])

async function handlePOST(request: NextRequest, { params }: { params: Promise<{ topicId: string }> }) {
  try {
    const session = await requireAuth()
    const userId = session.user.id
    const { topicId } = await params
    const topic = await ownedTopic(userId, topicId)
    if (!topic) return apiNotFound('Topic not found')

    const parsed = await readJson(request, bodySchema)
    if (!parsed.ok) return parsed.response

    // Every model call counts toward the limit; a request that turns out invalid or stale does not.
    const admit = CALLS_THE_TUTOR.has(parsed.data.event)
      ? async () => {
          const limit = await tutorLimiter.check(userId)
          return limit.ok ? ({ ok: true } as const) : ({ ok: false, retryAfterSeconds: limit.retryAfterSeconds } as const)
        }
      : undefined
    const timeZone = await studentTimeZone()
    const run = (onSentence?: (text: string) => void) => runPracticeTutor(userId, topic, parsed.data, { timeZone, admit, onSentence })
    const streamed = process.env.PRACTICE_TUTOR_STREAM !== 'false' && (request.headers.get('accept') ?? '').includes('application/x-ndjson')
    if (!streamed) return resultResponse(await run())

    // The tutor's reply is sent as it is released: sentence events, then the same body the JSON answer has. A request that ends
    // before the first sentence is answered exactly as above, with its status code.
    const started = await streamAfterFirstSentence(run, async (settled) => {
      const response = settled.ok ? resultResponse(settled.value) : failureResponse(settled.error)
      const payload = (await response.json().catch(() => null)) as { error?: { message?: unknown; details?: { code?: unknown; retryable?: unknown } } } | null
      if (response.ok) return { type: 'done', body: payload }
      const details = payload?.error?.details
      return {
        type: 'error',
        status: response.status,
        code: typeof details?.code === 'string' ? details.code : null,
        retryable: details?.retryable === true,
      }
    })
    if (started.kind === 'settled') return started.settled.ok ? resultResponse(started.settled.value) : failureResponse(started.settled.error)
    return new NextResponse(started.stream, {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    })
  } catch (error) {
    if (isUnauthorizedError(error)) return apiUnauthorized()
    return failureResponse(error)
  }
}

/** How a run that ended is answered: the body, or why the step could not take the request. */
function resultResponse(result: PracticeTutorResult): NextResponse {
  if (result.status === 'stale') {
    return apiError(ApiErrorCode.CONFLICT, 'That problem is no longer in this practice.', { code: 'STALE_PRACTICE' }, 409)
  }
  if (result.status === 'moved') {
    return apiError(ApiErrorCode.CONFLICT, 'This problem was started over elsewhere.', { code: 'PRACTICE_MOVED', problem: result.row }, 409)
  }
  if (result.status === 'attempt_first') {
    return apiError(ApiErrorCode.CONFLICT, 'Check an answer first, or say you don\'t know.', { code: 'ATTEMPT_FIRST' }, 409)
  }
  if (result.status === 'not_allowed') {
    return apiError(ApiErrorCode.CONFLICT, 'Check an answer first.', { code: 'NOT_ALLOWED' }, 409)
  }
  if (result.status === 'rate_limited') {
    const response = apiError(
      ApiErrorCode.RATE_LIMITED,
      'You are asking quickly. Wait a moment, then try again.',
      { code: 'RATE_LIMITED', retryable: true },
      429
    )
    response.headers.set('Retry-After', String(result.retryAfterSeconds))
    return response
  }
  return NextResponse.json(result.body)
}

function failureResponse(error: unknown): NextResponse {
  if (error instanceof TutorUnavailableError) return tutorFailure(error)
  logServerError('Practice tutor error', error)
  return apiInternal('The tutor could not answer')
}

const stateQuery = z.object({
  problemId: z.string().max(100).default(''),
  // Needed when the id is a position: the problem there may have been replaced (`namedProblem`).
  problemTitle: z.string().max(2000).optional(),
  stepIndex: z.coerce.number().int().min(0).max(200),
})

/** Where one step's conversation stands (checks seen, whether a worked example is allowed), for a page that was just opened. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ topicId: string }> }) {
  try {
    const session = await requireAuth()
    const { topicId } = await params
    const topic = await ownedTopic(session.user.id, topicId)
    if (!topic) return apiNotFound('Topic not found')
    const parsed = stateQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams))
    if (!parsed.success) return apiInvalidInput('Invalid input', zodDetails(parsed.error))
    const state = await readPracticeTutorState(session.user.id, topic, parsed.data)
    if (!state) return apiError(ApiErrorCode.CONFLICT, 'That problem is no longer in this practice.', { code: 'STALE_PRACTICE' }, 409)
    const { contentId, help, ...rest } = state
    return NextResponse.json({ state: rest, contentId, ...(help ? { help } : {}) })
  } catch (error) {
    if (isUnauthorizedError(error)) return apiUnauthorized()
    logServerError('Practice tutor state error', error)
    return apiInternal('The tutor state could not be read')
  }
}

export const POST = withClientSignal(handlePOST)
