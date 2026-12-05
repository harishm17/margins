/**
 * What the browser measures for each turn (spec 19.10). Pure arithmetic over `performance.now()`
 * readings, so it is tested in node. Two reports come out of the same clock:
 * - `timing`, sent with the next turn request (the contract's fields), and
 * - the per-turn metrics entry, posted to /api/voice/metrics (ttft, ttfa, response, speech, tool, interrupts, and the
 *   numbers the phone test gates read: end of speech to first sound, what triggered an interruption, cut-offs).
 */
import type { VoiceTurnExtras } from '@/lib/voice/turn-contract'
import type { TurnMetrics } from './voice-api'

export type TurnClock = {
  /** The request was sent. */
  start: number
  /** Quiet after the last words of the answer that opened this turn (null when typed or not measured). */
  endpointWaitMs: number | null
  /**
   * When the student's last recognised word was heard, on the same `performance.now()` clock as `start` (null when typed).
   * It is the commit moment minus the quiet that followed the word, so the end-of-turn wait and any queue delay before
   * the request both sit inside `endOfSpeechToSoundMs`.
   */
  lastWordAt: number | null
  /** The student's words arrived after this turn was sent and before the coach's first sound: the turn went out too early. */
  cutOff: boolean
  /** The words that made the student's barge-in, and the share of them found in the coach's current sentence (null: the button, or no barge-in). */
  interruptTrigger: { words: string; overlap: number } | null
  /** What heard the answer that opened this turn (undefined when it was typed). */
  recognizer?: 'cloud' | 'device' | 'browser'
  /** How the answer began against the coach's sound: the first word came while it sounded, or msSinceSound after it ended (null when it did not follow a sound), and whether the answer reads as a piece of what the coach had voiced. Null when typed. */
  answerStart: { duringSound: boolean; msSinceSound: number | null; text?: string; overlap?: number } | null
  /** When the turn ended with no reply audio played (interrupted, failed, or a muted coach): a lower bound for the first sound. */
  endedAt: number | null
  firstEvent: number | null
  firstText: number | null
  firstSentence: number | null
  /** The first audio of the reply, not a filler line. */
  firstSpeak: number | null
  /** The `working` event, and the first thing after it: how long the graded step took as the browser saw it. */
  workingAt: number | null
  afterWorkingAt: number | null
  /** The stream ended with `done`. */
  doneAt: number | null
  /** Milliseconds of reply audio that played. */
  speechMs: number
  interrupted: boolean
}

export const emptyClock = (): TurnClock => ({
  start: 0,
  endpointWaitMs: null,
  lastWordAt: null,
  cutOff: false,
  interruptTrigger: null,
  answerStart: null,
  endedAt: null,
  firstEvent: null,
  firstText: null,
  firstSentence: null,
  firstSpeak: null,
  workingAt: null,
  afterWorkingAt: null,
  doneAt: null,
  speechMs: 0,
  interrupted: false,
})

/** A whole number of milliseconds from `from` to `to`, or undefined when either is missing or the order is wrong. */
function between(from: number | null, to: number | null): number | undefined {
  if (from === null || to === null) return undefined
  const ms = to - from
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined
}

/** The contract's `timing`: everything measured, nothing invented. */
export function buildTiming(clock: TurnClock): NonNullable<VoiceTurnExtras['timing']> {
  const timing: NonNullable<VoiceTurnExtras['timing']> = {}
  if (clock.endpointWaitMs !== null && Number.isFinite(clock.endpointWaitMs) && clock.endpointWaitMs >= 0) {
    timing.endpointWaitMs = Math.round(clock.endpointWaitMs)
  }
  const firstEvent = between(clock.start, clock.firstEvent)
  const firstSentence = between(clock.start, clock.firstSentence)
  const firstAudio = between(clock.start, clock.firstSpeak)
  if (firstEvent !== undefined) timing.requestToFirstEventMs = firstEvent
  if (firstSentence !== undefined) timing.requestToFirstSentenceMs = firstSentence
  if (firstAudio !== undefined) timing.requestToFirstAudioMs = firstAudio
  timing.interrupted = clock.interrupted
  return timing
}

/** The most characters of recognised text kept with an interruption (the metrics route accepts the same). */
export const TRIGGER_WORDS_MAX = 80

/**
 * The metrics entry for the turn. Fields with no value are left out. A spoken turn carries `endpointWaitMs` and
 * `cutOff` (false when it was not), so voiced turns can be counted from the entry; a typed turn carries neither.
 */
export function buildMetrics(clock: TurnClock): TurnMetrics {
  const metrics: TurnMetrics = {}
  const ttft = between(clock.start, clock.firstText)
  const ttfa = between(clock.start, clock.firstSpeak)
  const response = between(clock.start, clock.doneAt)
  const tool = between(clock.workingAt, clock.afterWorkingAt)
  if (ttft !== undefined) metrics.ttftMs = ttft
  if (ttfa !== undefined) metrics.ttfaMs = ttfa
  if (response !== undefined) metrics.responseMs = response
  if (clock.speechMs > 0) metrics.speechMs = Math.round(clock.speechMs)
  if (tool !== undefined) metrics.toolLatencyMs = tool
  if (clock.interrupted) metrics.interrupts = 1
  if (clock.lastWordAt !== null) {
    if (clock.endpointWaitMs !== null && Number.isFinite(clock.endpointWaitMs) && clock.endpointWaitMs >= 0) {
      metrics.endpointWaitMs = Math.round(clock.endpointWaitMs)
    }
    metrics.cutOff = clock.cutOff
    // The sound is the reply's first audio, not a filler line: a filler would hide the wait the gate is about.
    const toSound = between(clock.lastWordAt, clock.firstSpeak)
    if (toSound !== undefined) metrics.endOfSpeechToSoundMs = toSound
    // No audio: the wait up to the interruption, failure or end is the least the student waited. Without it the slowest
    // turns would be missing from the median.
    const noSound = clock.firstSpeak === null ? between(clock.lastWordAt, clock.endedAt) : undefined
    if (noSound !== undefined) metrics.noSoundAfterMs = noSound
    if (clock.answerStart) {
      metrics.startedDuringSound = clock.answerStart.duringSound
      if (clock.answerStart.msSinceSound !== null) metrics.msSinceSound = Math.max(0, Math.round(clock.answerStart.msSinceSound))
      if (clock.answerStart.text !== undefined) metrics.startText = clock.answerStart.text.slice(0, TRIGGER_WORDS_MAX)
      if (clock.answerStart.overlap !== undefined) metrics.startOverlap = clock.answerStart.overlap
    }
    if (clock.recognizer) metrics.recognizer = clock.recognizer
  }
  if (clock.interruptTrigger) {
    metrics.interruptTrigger = {
      words: clock.interruptTrigger.words.slice(0, TRIGGER_WORDS_MAX),
      overlap: clock.interruptTrigger.overlap,
    }
  }
  return metrics
}
