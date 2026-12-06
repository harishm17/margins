import { logServerError } from '@/lib/ops/log'
import { aiServiceHeaders } from '@/lib/ai-service/headers'
import { callSignal } from '@/lib/ai-service/client-signal'
import { readNdjson } from '@/lib/chat/events'
import type { MissKind } from '@/lib/tutor/state'

/** The body of POST /tutor/practice (ai-service PracticeTutorRequest). */
export type PracticeTutorRequest = {
  problem: string
  steps: { question: string; answer: string; acceptable_answers: string[]; tolerance?: number; hints: string[] }[]
  step_index: number
  working: string
  attempts: string[]
  hints_shown: string[]
  rung_allowed: number
  move: string
  final_allowed: boolean
  /** The answer the server graded as right, which a reply may confirm; the browser's own text is never used for it. */
  own_answer?: string
  ask_what_is_unclear: boolean
  claims: { text: string; quote: string; page?: number }[]
  weak_prerequisite?: { name: string; page?: number }
  first_wrong_step?: number
  confusable?: { name: string; summary: string }
  user_id: string
  project_id: string
  session_id?: string
}

/** The reply the service sends back (it never carries the model's private notes). */
export type PracticeTutorAnswer = {
  reply: string
  rung_used: number
  mistake: { located: boolean; where: string; kind: MissKind | null }
  reveals_answer: boolean
  leaked: boolean
  from_authored_hint: boolean
}

/** The tutor could not answer now. `code` is the AI service's error code when it gave one; `status` the HTTP status it answered with. */
export class TutorUnavailableError extends Error {
  readonly code: string | null
  readonly status: number
  constructor(code: string | null, status: number) {
    super(`The tutor is unavailable (${status}${code ? `, ${code}` : ''})`)
    this.name = 'TutorUnavailableError'
    this.code = code
    this.status = status
  }
}

// A reply can take a second model call to clear the leak check, and a third to regenerate; a streamed reply is read to its end
// inside this. Recall grading is one call.
const TUTOR_TIMEOUT_MS = 60_000

async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error_code?: unknown }
    return typeof body.error_code === 'string' ? body.error_code : null
  } catch {
    return null
  }
}

export async function postTutor<T>(path: string, request: unknown): Promise<T> {
  const aiServiceUrl = process.env.AI_SERVICE_URL || 'http://localhost:8000'
  let response: Response
  try {
    response = await fetch(`${aiServiceUrl}${path}`, {
      method: 'POST',
      headers: aiServiceHeaders(),
      body: JSON.stringify(request),
      signal: callSignal(TUTOR_TIMEOUT_MS),
    })
  } catch (error) {
    logServerError('Tutor request failed', error)
    throw new TutorUnavailableError('AI_UNREACHABLE', 503)
  }
  if (!response.ok) {
    const code = await errorCode(response)
    logServerError('Tutor request returned an error', undefined, { status: response.status, code })
    throw new TutorUnavailableError(code, response.status)
  }
  return (await response.json()) as T
}

/** One line of the service's practice stream (ai-service /tutor/practice/stream). */
type PracticeStreamEvent =
  | { type: 'start'; rungIfCut: number }
  | { type: 'sentence'; text: string }
  | { type: 'done'; reply: PracticeTutorAnswer }
  | { type: 'error'; code?: string }

function parsePracticeEvent(line: string): PracticeStreamEvent | null {
  try {
    const event = JSON.parse(line) as { type?: unknown; text?: unknown; reply?: unknown; code?: unknown; rung_if_cut?: unknown }
    if (event.type === 'start' && typeof event.rung_if_cut === 'number') return { type: 'start', rungIfCut: event.rung_if_cut }
    if (event.type === 'sentence' && typeof event.text === 'string') return { type: 'sentence', text: event.text }
    if (event.type === 'done' && event.reply && typeof event.reply === 'object') return { type: 'done', reply: event.reply as PracticeTutorAnswer }
    if (event.type === 'error') return { type: 'error', code: typeof event.code === 'string' ? event.code : undefined }
  } catch {
    // A line that is not an event is skipped, as in the chat stream.
  }
  return null
}

/**
 * One practice tutor reply. Each sentence the service releases (it has passed every leak check, together with the sentences
 * before it) goes to `onSentence` as it arrives; the answer is the final event, with the reply's fields. A failure before the
 * first byte is an HTTP error and one after it an `error` event: both are a TutorUnavailableError, and a stream that ends
 * without its final event is the same, so a half reply is never taken for a whole one. The first event, before any sentence,
 * goes to `onStart` with the rung the reply counts as if the stream breaks after sentences were shown (the service's own rule
 * for a reply stopped part way, so both sides record the same rung).
 */
export async function requestPracticeTutor(
  request: PracticeTutorRequest,
  onSentence?: (text: string) => void,
  onStart?: (rungIfCut: number) => void
): Promise<PracticeTutorAnswer> {
  const aiServiceUrl = process.env.AI_SERVICE_URL || 'http://localhost:8000'
  let response: Response
  try {
    response = await fetch(`${aiServiceUrl}/tutor/practice/stream`, {
      method: 'POST',
      headers: aiServiceHeaders(),
      body: JSON.stringify(request),
      signal: callSignal(TUTOR_TIMEOUT_MS),
    })
  } catch (error) {
    logServerError('Tutor request failed', error)
    throw new TutorUnavailableError('AI_UNREACHABLE', 503)
  }
  if (!response.ok || !response.body) {
    const code = await errorCode(response)
    logServerError('Tutor request returned an error', undefined, { status: response.status, code })
    throw new TutorUnavailableError(code, response.status)
  }
  let answer: PracticeTutorAnswer | null = null
  try {
    for await (const event of readNdjson(response.body, parsePracticeEvent)) {
      if (event.type === 'start') onStart?.(event.rungIfCut)
      else if (event.type === 'sentence') onSentence?.(event.text)
      else if (event.type === 'done') answer = event.reply
      else {
        logServerError('Tutor stream reported an error', undefined, { code: event.code ?? null })
        throw new TutorUnavailableError(event.code ?? null, 503)
      }
    }
  } catch (error) {
    if (error instanceof TutorUnavailableError) throw error
    logServerError('Tutor stream broke', error)
    throw new TutorUnavailableError('AI_UNREACHABLE', 503)
  }
  if (!answer) throw new TutorUnavailableError('AI_UNREACHABLE', 503)
  return answer
}

/** The body of POST /tutor/reader (ai-service ReaderTutorRequest). */
export type ReaderTutorRequest = {
  passage: string
  chunk_id: string
  student_take: string
  cant_parse: boolean
  rung: number
  claims: { text: string; quote: string; page?: number }[]
  user_id: string
  project_id: string
  session_id?: string
}

/** The statements about the passage and the one check question that ends them. */
export type ReaderTutorAnswer = { reply: string; check_question: string }

export const requestReaderTutor = (request: ReaderTutorRequest): Promise<ReaderTutorAnswer> => postTutor('/tutor/reader', request)
