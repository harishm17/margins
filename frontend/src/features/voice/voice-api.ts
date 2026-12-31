/** The voice routes, as the browser calls them. */
import { apiFetch, ApiError, isApiError, parseApiError } from '@/lib/api/client'
import type { VoiceSessionTerms, VoiceTurnExtras } from '@/lib/voice/turn-contract'

export type VoiceUsage = {
  dailyMinutes: number
  usedSeconds: number
  remainingSeconds: number
  hasLiveSession: boolean
  /** The server can mint cloud speech tokens (spec 19.12), and from which providers, in order. Missing from an older server. */
  cloudSpeech?: boolean
  cloudProviders?: Array<'deepgram' | 'assemblyai'>
}

export type VoiceStyle = 'oral_quiz' | 'teach_back' | 'guided_reading'

export type CreateSessionInput = {
  projectId: string
  mode: 'topic_drill' | 'sprint'
  topicId?: string
  style: VoiceStyle
  focus: string | null
  language: string
  conceptId?: string
  /** End the voice practice open elsewhere and start this one ("Start here instead"). */
  takeOver?: boolean
}

export type CreatedSession = Partial<VoiceSessionTerms> & {
  sessionId: string
  questionCount: number
  mode: 'topic_drill' | 'sprint'
  style: VoiceStyle
  focus: string | null
  /** The server can mint cloud speech tokens for this session (spec 19.12). */
  cloudSpeech?: boolean
}

/**
 * The updates that close a session and are still on their way. The lobby can open before the server has them, and would
 * then take the practice just ended for one open elsewhere, so what depends on open sessions waits for them.
 */
let closing: Promise<unknown> = Promise.resolve()

/** An update that hangs is given up after this long, so the lobby never waits on one for good. */
const PATCH_TIMEOUT_MS = 10_000

export async function getVoiceUsage(signal?: AbortSignal): Promise<VoiceUsage> {
  await closing
  return apiFetch<VoiceUsage>('/api/voice/usage', { signal })
}

export async function createVoiceSession(input: CreateSessionInput): Promise<CreatedSession> {
  await closing
  return apiFetch<CreatedSession>('/api/voice/session', { method: 'POST', json: input })
}

/**
 * What /api/voice/speech-token returns: the provider, the recognizer's address, a short-lived token and how long the
 * stream may run (the voice time left today).
 */
export type CloudSpeechGrant = { provider: 'deepgram' | 'assemblyai'; url: string; token: string; maxSeconds?: number }

/** `exclude`: providers whose stream refused this session, so the server tries the next one. */
export const getCloudSpeechGrant = (sessionId: string, exclude: string[] = []) =>
  apiFetch<CloudSpeechGrant>('/api/voice/speech-token', {
    method: 'POST',
    json: exclude.length > 0 ? { sessionId, exclude } : { sessionId },
  })

/** True for the 422 that says the topic has no claims from the student's pages for teach-back or guided reading. */
export function requiresClaims(error: unknown): boolean {
  return (
    isApiError(error) &&
    error.status === 422 &&
    typeof error.body === 'object' &&
    error.body !== null &&
    (error.body as { requiresClaims?: unknown }).requiresClaims === true
  )
}

/** True for the 422 that asks the student to create notes and a quiz first. */
export function requiresGeneration(error: unknown): boolean {
  return (
    isApiError(error) &&
    error.status === 422 &&
    typeof error.body === 'object' &&
    error.body !== null &&
    (error.body as { requiresGeneration?: unknown }).requiresGeneration === true
  )
}

type SessionPatch = {
  sessionId: string
  status?: 'active' | 'ended' | 'aborted'
  heartbeat?: boolean
  incrementInterruptCount?: number
  lastDetectedLanguage?: string | null
}

/**
 * PATCH the session and ignore the answer. `keepalive` lets the request finish while the page
 * is closing (pagehide); a failed update never matters to the student, so errors are swallowed.
 */
export function patchVoiceSession(patch: SessionPatch, options: { keepalive?: boolean } = {}): Promise<void> {
  const sent = fetch('/api/voice/session', {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
    keepalive: options.keepalive ?? false,
    signal: AbortSignal.timeout(PATCH_TIMEOUT_MS),
  }).then(
    () => undefined,
    () => undefined
  )
  if (patch.status === 'ended' || patch.status === 'aborted') closing = Promise.all([closing, sent])
  return sent
}

/** One turn's entry in the session metrics (the fields the metrics route accepts). */
export type TurnMetrics = {
  ttftMs?: number
  ttfaMs?: number
  responseMs?: number
  /** Milliseconds of reply audio that played. */
  speechMs?: number
  /** From the server starting a graded step to the first thing after it, as the browser saw it. */
  toolLatencyMs?: number
  /** 1 when the student cut this turn off. */
  interrupts?: number
  /** Voiced turns only: the quiet after the last words before the turn was sent. */
  endpointWaitMs?: number
  /** Voiced turns only: from the last recognised word to the first reply audio (a filler line does not count). Missing when no reply audio played. */
  endOfSpeechToSoundMs?: number
  /** Voiced turns only: the student kept talking after the turn was sent, before the coach's first sound. */
  cutOff?: boolean
  /** The recognised words that made a barge-in (at most 80 characters) and the share of them (0 to 1) found in what the coach had voiced. Missing for the button. */
  interruptTrigger?: { words: string; overlap: number }
  /** Voiced turns only: what heard the answer. */
  recognizer?: 'cloud' | 'device' | 'browser'
  /** Voiced turns only: the first word of the answer came while the coach's sound was playing. */
  startedDuringSound?: boolean
  /** Voiced turns only: the first word came this long after the coach's sound ended (missing when it came during the sound or there was none). */
  msSinceSound?: number
  /** Answers that began during the coach's sound or within the echo grace after it: their first 80 characters, for judging by ear. */
  startText?: string
  /** The same answers: the share (0 to 1) of their words that the coach's last voiced text contains. */
  startOverlap?: number
  /** Voiced turns with no reply audio: the wait from the last word to the interruption, failure or end. The sound would have come no sooner. */
  noSoundAfterMs?: number
}

/**
 * One field at a time: a bad value drops that field, never the whole entry (the route is strict and refuses all of it).
 * Numbers must be finite and not negative; the trigger and the enums must have the shape the route accepts.
 */
export function cleanMetrics(entry: TurnMetrics): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'interruptTrigger') {
      const trigger = value as Partial<NonNullable<TurnMetrics['interruptTrigger']>> | null | undefined
      if (trigger && typeof trigger.words === 'string' && typeof trigger.overlap === 'number' && Number.isFinite(trigger.overlap)) {
        clean.interruptTrigger = { words: trigger.words.slice(0, 80), overlap: Math.min(1, Math.max(0, trigger.overlap)) }
      }
    } else if (key === 'recognizer') {
      if (value === 'cloud' || value === 'device' || value === 'browser') clean.recognizer = value
    } else if (key === 'startText') {
      if (typeof value === 'string') clean.startText = value.slice(0, 80)
    } else if (key === 'startOverlap') {
      if (typeof value === 'number' && Number.isFinite(value)) clean.startOverlap = Math.min(1, Math.max(0, value))
    } else if (key === 'cutOff' || key === 'startedDuringSound') {
      if (typeof value === 'boolean') clean[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      clean[key] = value
    }
  }
  return clean
}

export function postVoiceMetrics(sessionId: string, entry: TurnMetrics): void {
  const clean = cleanMetrics(entry)
  if (Object.keys(clean).length === 0) return
  void fetch('/api/voice/metrics', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, entry: clean }),
  }).catch(() => undefined)
}

/**
 * Open one turn. Resolves with the streaming response; a non-200 answer (the stream never
 * started) throws an ApiError whose `code` is `error.details.code` (SESSION_ENDED, ...).
 */
export async function openVoiceTurn(
  sessionId: string,
  utterance: string,
  signal: AbortSignal,
  extras: VoiceTurnExtras = {}
): Promise<Response> {
  let response: Response
  try {
    response = await fetch('/api/voice/turn', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ sessionId, utterance, ...extras }),
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError({ status: 0, code: 'NETWORK', message: 'You seem to be offline.' })
  }
  if (response.ok && response.body) return response
  const body: unknown = await response.json().catch(() => undefined)
  throw parseApiError(response.status, body, response.headers)
}
