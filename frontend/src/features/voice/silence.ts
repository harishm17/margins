/**
 * Turns the speech recognizer's running result list into whole utterances.
 *
 * Pure logic (timers are injected) so it can be tested without a browser. The recognizer
 * (continuous, interim results) reports every result so far; a result is "final" once the
 * recognizer is sure of it. We treat the utterance as finished when everything pending is
 * final and the end-of-turn wait passes with no new result (end-of-turn.ts: it depends on what
 * the student is doing and on how the last words end). If a result stays interim for a long time
 * (some browsers never finalise the last phrase) `staleInterimMs` commits it anyway.
 */
import { END_OF_TURN_CAP_MS, END_OF_TURN_WAIT_MS } from '@/lib/voice/turn-contract'
import { stemmer } from 'stemmer'
import { isBackchannel } from './backchannel'

export type SpeechResult = { transcript: string; isFinal: boolean }

export type Timers = {
  set: (fn: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}

export const STALE_INTERIM_MS = 2500
/** The quiet that makes the screen say "still listening" (the wait itself is longer). */
export const HOLD_AFTER_MS = 700
/** Shorter than this (after trimming) is noise ("uh", a click) and is dropped. */
export const MIN_UTTERANCE_CHARS = 2
/** How long after the coach's sound ends the microphone can still hear it (room and speaker tail, recognizer delay). */
export const ECHO_GRACE_MS = 1500

const browserTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function joinTranscripts(parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Something a person could have said: at least one letter or digit, and long enough. */
export function isSpeakable(text: string, minChars = MIN_UTTERANCE_CHARS): boolean {
  const trimmed = text.trim()
  return trimmed.length >= minChars && /[\p{L}\p{N}]/u.test(trimmed)
}

/** What the collector knows when it picks the wait: the words so far and whether the last one is still interim. */
export type WaitInfo = { text: string; interim: boolean }

/**
 * How a finished utterance ended. `waitedMs` is the quiet since the waiting text last changed (a new word, not a repeat
 * of the same words), plus the quiet the recognizer had already waited out when it handed that text over. `early`: the
 * student pressed Done.
 */
export type CommitInfo = {
  waitedMs: number
  early: boolean
  /** How long before the commit the first of these words was heard (to tell whether the answer began while the coach was still sounding). */
  startedAgoMs: number
}

export type UtteranceCollectorOptions = {
  /** The wait after the last words for these words; default is the short-answer wait. */
  waitMs?: (info: WaitInfo) => number
  /**
   * Quiet already past when the recognizer handed over the words just given to `update` (cloud segments close after
   * some silence). Read once per change of the text and kept with it: it is taken off the wait and added to `waitedMs`.
   */
  credit?: () => number
  staleInterimMs?: number
  holdAfterMs?: number
  minChars?: number
  timers?: Timers
  now?: () => number
  /** A finished utterance, the joined final segments. */
  onCommit: (text: string, info: CommitInfo) => void
  /** The words heard so far and not yet committed (final and interim together). */
  onInterim?: (text: string) => void
  /** True once the quiet has lasted `holdAfterMs` with words pending (the wait is running); false when it ends. */
  onHold?: (holding: boolean) => void
}

export type UtteranceCollector = {
  /** Feed the full result list of the current recognition run. `firstHeardAgoMs`: when the words were first heard, if the caller saw them before deciding to pass them on. */
  update: (results: SpeechResult[], firstHeardAgoMs?: number) => void
  /** The text of `results` that has not been committed or skipped yet. */
  peek: (results: SpeechResult[]) => string
  /** Forget everything heard so far (echo of the coach, or the mic was paused). */
  skip: (results: SpeechResult[]) => void
  /** Commit what is pending now, without waiting for silence (the Done control, or the recognizer ended). */
  flush: () => void
  /** The recognizer restarted: its result list starts again from zero. */
  reset: () => void
  dispose: () => void
}

export function createUtteranceCollector(options: UtteranceCollectorOptions): UtteranceCollector {
  const waitMs = options.waitMs ?? (() => END_OF_TURN_WAIT_MS.short_answer)
  const holdAfterMs = options.holdAfterMs ?? HOLD_AFTER_MS
  const now = options.now ?? Date.now
  const staleInterimMs = options.staleInterimMs ?? STALE_INTERIM_MS
  const minChars = options.minChars ?? MIN_UTTERANCE_CHARS
  const timers = options.timers ?? browserTimers

  let consumed = 0
  let lastLength = 0
  let pending: SpeechResult[] = []
  let timer: unknown = null
  let holdTimer: unknown = null
  let holding = false
  let lastText = ''
  /** When the last new word of the waiting text was heard: the one value every commit (timer or Done) reads. */
  let lastWordAt = 0
  let firstWordAt = 0

  const setHolding = (next: boolean) => {
    if (holding === next) return
    holding = next
    options.onHold?.(next)
  }

  const clearTimer = () => {
    if (timer !== null) timers.clear(timer)
    if (holdTimer !== null) timers.clear(holdTimer)
    timer = null
    holdTimer = null
    setHolding(false)
  }

  const pendingOf = (results: SpeechResult[]) => results.slice(Math.min(consumed, results.length))

  const commit = (early: boolean) => {
    clearTimer()
    const waitedMs = Math.max(0, now() - lastWordAt)
    lastText = ''
    const text = joinTranscripts(pending.map((result) => result.transcript))
    consumed = lastLength
    pending = []
    options.onInterim?.('')
    if (isSpeakable(text, minChars)) options.onCommit(text, { waitedMs, early, startedAgoMs: Math.max(0, now() - firstWordAt) })
  }

  return {
    update(results, firstHeardAgoMs = 0) {
      lastLength = results.length
      pending = pendingOf(results)
      clearTimer()
      const text = joinTranscripts(pending.map((result) => result.transcript))
      options.onInterim?.(text)
      if (!text) {
        lastText = ''
        return
      }
      const interim = pending.some((result) => !result.isFinal)
      // A cloud segment closes after some quiet: the quiet already past comes with the final result.
      const credit = interim ? 0 : Math.max(0, options.credit?.() ?? 0)
      // The same words again (a final flag, a noise hold that sent no new word) are not a later last word: the wait
      // restarts (the noise is meant to hold the turn), but the time of the last word stays, and a credit that arrives
      // with the final of the same words moves it earlier, never later.
      // Compared as words: a final that only adds punctuation or changes case is not a later word.
      const sameWords = lastText !== '' && words(text).join(' ') === words(lastText).join(' ')
      if (!sameWords) {
        if (lastText === '') firstWordAt = now() - Math.max(0, firstHeardAgoMs)
        lastText = text
        lastWordAt = now() - credit
      } else if (credit > 0) {
        lastWordAt = Math.min(lastWordAt, now() - credit)
      }
      const base = waitMs({ text, interim })
      const wait = Math.min(END_OF_TURN_CAP_MS, interim ? Math.max(base, staleInterimMs) : Math.max(0, base - credit))
      timer = timers.set(() => commit(false), wait)
      if (wait > holdAfterMs) holdTimer = timers.set(() => setHolding(true), holdAfterMs)
    },
    peek(results) {
      return joinTranscripts(pendingOf(results).map((result) => result.transcript))
    },
    skip(results) {
      clearTimer()
      consumed = results.length
      lastText = ''
      lastLength = results.length
      pending = []
      options.onInterim?.('')
    },
    flush() {
      if (pending.length > 0) commit(true)
      else clearTimer()
    },
    reset() {
      clearTimer()
      consumed = 0
      lastText = ''
      lastLength = 0
      pending = []
      options.onInterim?.('')
    },
    dispose() {
      clearTimer()
    },
  }
}

// ---- Echo --------------------------------------------------------------------------------

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)

/**
 * True when what the recognizer heard is (mostly) the coach's own voice coming back through
 * the speakers, so it must not count as the student talking over the coach.
 */
export function isEcho(heard: string, spoken: string): boolean {
  const heardWords = words(heard).map(stem)
  const spokenWords = words(spoken).map(stem)
  if (heardWords.length === 0 || spokenWords.length === 0) return false

  const heardJoined = ` ${heardWords.join(' ')} `
  const spokenJoined = ` ${spokenWords.join(' ')} `
  if (spokenJoined.includes(heardJoined)) return true

  if (heardWords.length < 3) return false
  const spokenSet = new Set(spokenWords)
  const matching = heardWords.filter((word) => spokenSet.has(word)).length
  return matching / heardWords.length >= 0.8
}

// ---- What the coach has voiced -------------------------------------------------------------
// One definition, used by barge-in, the words carried over a recognizer restart, the cut-off check and the overlap
// evidence: the caller passes the text the coach has actually played lately (never text that is still to come).

/**
 * Words that carry no evidence either way: a heard "the" matching the coach's "the" does not make an echo, and it does
 * not make a new word either. Question and command words ("what", "that", "again", "can", "wait", "no") are not here: a
 * person interrupting says exactly those.
 */
const FUNCTION_WORDS = new Set(
  ('the a an of to in on at for and or but so it its is are was were be been am this these those with as by from if then than ' +
    'there here has have had do does did will would i you he she we they me my your our them his her').split(' ')
)

/**
 * The Porter stemmer, an established one rather than endings of our own: "nodes" and "node", "stores" and "stored",
 * "entries" and "entry" fold together. It also folds "notes" with "noted" (both are forms of "note", so that is
 * right) and keeps "hat" apart from "hated" and "str" from "string".
 */
const stem = (word: string): string => stemmer(word)

/** The words of `text` that count as evidence: lower case, endings folded, function words and stray letters left out. */
export function contentWords(text: string): string[] {
  return words(text)
    .filter((word) => (word.length > 1 || /\d/.test(word)) && !FUNCTION_WORDS.has(word))
    .map(stem)
}

/** How many of the heard words are not words the coach voiced. */
export function newWordCount(heard: string, voiced: string): number {
  const voicedSet = new Set(contentWords(voiced))
  // Different words: "nodes nodes" is one new word, not two.
  return new Set(contentWords(heard).filter((word) => !voicedSet.has(word))).size
}

/**
 * Barge-in needs two recognised words that the coach did not voice. One misheard word of the coach's own speech is
 * common on a phone speaker, and a single new word is as likely to be a cough or a nod as a person; two new words in a
 * row are not. The button (`interrupt()`) is the way to stop the coach with no words.
 */
export const BARGE_IN_NEW_WORDS = 2

/**
 * Short phrases that stop the coach on their own, whatever the coach said: they are made of function and command words
 * that the two-new-words rule counts as one word or none ("stop it", "hold on", "I'm lost"). They sit beside the
 * backchannel list in meaning: that one is a nod, this one is a hand up. Apostrophes are dropped ("I'm" is "im"). A bare
 * "no" is not here, since the coach says "No, ..." itself; "no no" and "wait, no" are.
 */
const INTERRUPTION_PHRASES: string[][] = [
  ['stop'], ['wait'], ['hold', 'on'], ['no', 'no'], ['excuse', 'me'], ['sorry'], ['im', 'lost'], ['go', 'back'], ['repeat', 'that'], ['say', 'that', 'again'],
]

const phraseWords = (text: string): string[] => words(text.replace(/['’]/g, ''))

/** True when what was heard begins with one of the interruption phrases. */
export function leadsWithInterruptionPhrase(heard: string): boolean {
  const heardWords = phraseWords(heard)
  return INTERRUPTION_PHRASES.some((phrase) => phrase.every((word, at) => heardWords[at] === word))
}

/**
 * True when `heard` is a real interruption of the coach: an interruption phrase, or else not a backchannel and at least
 * two different words the coach did not voice.
 */
export function isInterruption(heard: string, voiced: string): boolean {
  if (leadsWithInterruptionPhrase(heard)) return true
  return !isBackchannel(heard) && newWordCount(heard, voiced) >= BARGE_IN_NEW_WORDS
}

/**
 * True when `heard` is the student going on with an answer that was just sent: not a nod, and at least one word the
 * coach did not voice. One word is enough here: nothing is being stopped, and this only marks the turn as sent too early.
 */
export function continuesAnswer(heard: string, voiced: string): boolean {
  return !isBackchannel(heard) && newWordCount(heard, voiced) >= 1
}

/**
 * The share (0 to 1, two decimals) of the heard words that the coach voiced. It is kept as evidence: an echo of the
 * coach is mostly the coach's words, while a person's "wait, what is that" shares a word or two at most.
 */
export function overlapShare(heard: string, voiced: string): number {
  const heardWords = contentWords(heard)
  if (heardWords.length === 0) return 0
  const voicedSet = new Set(contentWords(voiced))
  const shared = heardWords.filter((word) => voicedSet.has(word)).length
  return Math.round((shared / heardWords.length) * 100) / 100
}

/**
 * What to make of words the recognizer just heard. The echo check always comes first: while the coach sounds (or just
 * after), its own "Sorry, I meant the left child" or "Wait until the loop finishes" coming back through the microphone
 * must not hand-up the coach. The phrase list and the two-new-words rule apply only to text that is not an echo. The
 * cost is a student repeating the coach word for word; the interrupt button covers that.
 */
export function classifyHeard(heard: string, voiced: string, state: { echoWindow: boolean; coachActive: boolean }): 'echo' | 'interruption' | 'other' {
  if (state.echoWindow && isEcho(heard, voiced)) return 'echo'
  if (state.coachActive && isInterruption(heard, voiced)) return 'interruption'
  return 'other'
}

// ---- Idle --------------------------------------------------------------------------------

export type IdleAction = 'none' | 'gentle' | 'end'

/** Silence after the coach asked something, before the one gentle line (spec 19.8). Never earlier. */
export const GENTLE_AFTER_MS = 10_000
/** A talking student who stays silent this long since the coach finished has gone: end the session. */
export const VOICE_END_MS = 120_000
export const TEXT_END_MS = 10 * 60_000

/**
 * What to do when the student has been silent for `idleMs` since the coach last finished:
 * - a talking student gets one gentle line per question after 10 s (not a turn, nothing is recorded),
 *   and only when the coach is waiting for an answer;
 * - the session ends after a long silence; a typing student gets a much longer wait and no line,
 *   since typing is slow and silent.
 */
export function idleAction(input: {
  inputMode: 'voice' | 'text'
  idleMs: number
  /** The gentle line was already shown for this question. */
  gentleShown: boolean
  /** The coach asked something and waits (the server's `listen` is not `none`). */
  waitingForAnswer: boolean
}): IdleAction {
  if (input.inputMode === 'text') return input.idleMs >= TEXT_END_MS ? 'end' : 'none'
  if (input.idleMs >= VOICE_END_MS) return 'end'
  if (!input.gentleShown && input.waitingForAnswer && input.idleMs >= GENTLE_AFTER_MS) return 'gentle'
  return 'none'
}
