/**
 * The phone-test gates, computed from one session's stored metrics (docs/voice-device-test.md).
 * Pure arithmetic over the entries the browser posted; scripts/voice-device-report.ts only reads the row and prints.
 *
 * A gate is PASS only when the data in front of it shows it holds. When the data cannot show it (turns with no reply
 * audio, too few turns, fewer deliberate interruptions heard than made, no echo evidence) the gate is CHECK, never PASS.
 */

import { ECHO_GRACE_MS } from '../../features/voice/silence'

export type ReportEntry = {
  endpointWaitMs?: number
  endOfSpeechToSoundMs?: number
  noSoundAfterMs?: number
  cutOff?: boolean
  interrupts?: number
  interruptTrigger?: { words: string; overlap: number }
  recognizer?: 'cloud' | 'device' | 'browser'
  startedDuringSound?: boolean
  msSinceSound?: number
  startText?: string
  startOverlap?: number
}

export const GATES = { maxCutOffRate: 0.05, maxMedianMs: 1500, maxP95Ms: 3000 }
/** Deliberate interruptions per session, as docs/voice-device-test.md asks. */
export const DELIBERATE_INTERRUPTIONS = 2
/** At this share of the heard words found in what the coach voiced, an interruption or an answer looks like the coach hearing itself. */
export const SUSPECT_SHARE = 0.5
/** Voiced turns a session needs before a 5% cut-off rate means something: one cut-off in 20 turns is already 5%. */
export const MIN_VOICED_TURNS = 40

export type GateStatus = 'PASS' | 'FAIL' | 'CHECK'
export type Gate = { name: string; status: GateStatus; detail: string }

export type DeviceReport = {
  turns: number
  /** Turns the student spoke (a typed turn has no wait). */
  voicedTurns: number
  /** Voiced turns where a reply sound was measured. */
  timedTurns: number
  /** Voiced turns with no reply sound that still say how long the student waited (at least that long). */
  boundedTurns: number
  medianMs: number | null
  p95Ms: number | null
  /** The same with the bounded turns counted at the least they waited: the slowest turns are not left out. */
  atLeastMedianMs: number | null
  atLeastP95Ms: number | null
  cutOffs: number
  cutOffRate: number | null
  /** Cut-offs beyond the deliberate pauses the tester says they made. */
  unplannedCutOffs: number
  deliberatePauses: number
  /** Barge-ins by recognised words, not counting the words that continued an answer sent too early; the button is counted apart. */
  interruptions: { words: string; overlap: number }[]
  buttonInterrupts: number
  /** Answers that began during the coach's sound or within the echo grace after it, with their first words and the share the coach had voiced: judge them by ear. */
  startSuspects: { text: string; overlap: number; during: boolean }[]
  /** Of those, the ones whose share is at the suspect level: the coach may have opened them. */
  echoSuspects: number
  /** Answers whose first word came while the coach was sounding (each speech interruption makes one), and within the echo grace after it. */
  duringSoundTurns: number
  justAfterSoundTurns: number
  /** Voiced turns that carry the echo evidence at all. */
  echoChecked: number
  recognizers: Record<string, number>
  /** Turns the session counted but no longer stores (the route keeps the last 200). */
  droppedEntries: number
  /** How many interruptions by speech the tester made on purpose. */
  deliberate: number
  gates: Gate[]
}

/** Nearest-rank percentile: the smallest value with at least p of the values at or below it. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

/** The middle value; for an even count the upper of the two middle ones, so a slow half is not hidden. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

export type ReportOptions = {
  /** Entries the session counted in all (the route keeps the last 200). */
  total?: number
  deliberate?: number
  pauses?: number
}

export function buildDeviceReport(entries: ReportEntry[], options: ReportOptions = {}): DeviceReport {
  const total = options.total ?? entries.length
  const deliberate = options.deliberate ?? DELIBERATE_INTERRUPTIONS
  const pauses = options.pauses ?? 0

  const voiced = entries.filter((entry) => entry.endpointWaitMs !== undefined || entry.cutOff !== undefined)
  const timed = voiced.flatMap((entry) => (entry.endOfSpeechToSoundMs === undefined ? [] : [entry.endOfSpeechToSoundMs]))
  const bounds = voiced.flatMap((entry) =>
    entry.endOfSpeechToSoundMs === undefined && entry.noSoundAfterMs !== undefined ? [entry.noSoundAfterMs] : []
  )
  const medianMs = median(timed)
  const p95Ms = percentile(timed, 0.95)
  const atLeastMedianMs = median([...timed, ...bounds])
  const atLeastP95Ms = percentile([...timed, ...bounds], 0.95)
  const cutOffs = voiced.filter((entry) => entry.cutOff === true).length
  const cutOffRate = voiced.length > 0 ? cutOffs / voiced.length : null

  // A barge-in on words that went on with an answer sent too early is that cut-off, not the coach hearing itself.
  const interruptions = entries.flatMap((entry) => (entry.interruptTrigger && !entry.cutOff ? [entry.interruptTrigger] : []))
  const buttonInterrupts = entries.filter((entry) => (entry.interrupts ?? 0) > 0 && !entry.interruptTrigger).length
  const suspected = interruptions.filter((item) => item.overlap >= SUSPECT_SHARE)

  // Did the coach open a turn by itself? Evidence is time alone: an answer whose first word came while the coach was
  // sounding (each deliberate interruption makes one) or within the echo grace after it is a suspect, and is listed with
  // its words and share for judging by ear. A word test cannot find a misheard echo, since the word rules already let it
  // through; a quick answer that reuses the question's words is listed too but its share only matters from 0.5.
  const checked = voiced.filter((entry) => entry.startedDuringSound !== undefined)
  const duringSoundTurns = checked.filter((entry) => entry.startedDuringSound).length
  const justAfterSoundTurns = checked.filter(
    (entry) => !entry.startedDuringSound && entry.msSinceSound !== undefined && entry.msSinceSound < ECHO_GRACE_MS
  ).length
  const startSuspects = checked.flatMap((entry) =>
    entry.startedDuringSound || (entry.msSinceSound !== undefined && entry.msSinceSound < ECHO_GRACE_MS)
      ? [{ text: entry.startText ?? '', overlap: entry.startOverlap ?? 0, during: Boolean(entry.startedDuringSound) }]
      : []
  )
  const echoSuspects = startSuspects.filter((item) => item.overlap >= SUSPECT_SHARE).length
  const recognizers: Record<string, number> = {}
  for (const entry of voiced) {
    const kind = entry.recognizer ?? 'unknown'
    recognizers[kind] = (recognizers[kind] ?? 0) + 1
  }

  // The tester makes a known number of deliberate interruptions. More than that were the coach cutting itself off; fewer
  // were not heard (the iPhone's browser recognizer is off while the coach speaks, so only the button works there).
  const selfTrigger: Gate = (() => {
    const name = 'Self-triggered turns: 0'
    const reasons: string[] = []
    const surplus = interruptions.length - deliberate
    if (surplus > 0) reasons.push(`${interruptions.length} interruptions by speech but ${deliberate} deliberate`)
    if (interruptions.length < deliberate) {
      reasons.push(`only ${interruptions.length} of ${deliberate} deliberate interruptions were heard by speech, so the coach's own voice was not tested while it spoke (the iPhone's browser recognizer is off then)`)
    }
    if (suspected.length > 0) reasons.push(`judge by ear: ${suspected.map((item) => `"${item.words}" (${item.overlap.toFixed(2)})`).join(', ')}`)
    if (checked.length === 0) reasons.push('no turn carries timing evidence for the coach opening a turn by itself')
    if (echoSuspects > 0) {
      reasons.push(`${echoSuspects} answer(s) began during or within ${ECHO_GRACE_MS} ms of the coach's sound with half or more of their words the coach's own: the coach may have opened them (listed below, judge by ear)`)
    }
    if (reasons.length === 0) {
      return { name, status: 'PASS', detail: `${interruptions.length} interruption(s) by speech, ${deliberate} deliberate, none repeating the coach; ${checked.length} answers checked for starting during or just after the coach's sound` }
    }
    return { name, status: 'CHECK', detail: reasons.join('; ') }
  })()

  const cutOffGate: Gate = (() => {
    const name = 'Cut-offs under 5% of voiced turns'
    if (cutOffRate === null) return { name, status: 'FAIL', detail: 'no voiced turns' }
    const detail = `${cutOffs} of ${voiced.length} (${(cutOffRate * 100).toFixed(1)}%)`
    if (cutOffRate >= GATES.maxCutOffRate) return { name, status: 'FAIL', detail }
    if (voiced.length < MIN_VOICED_TURNS) {
      return { name, status: 'CHECK', detail: `${detail}; fewer than ${MIN_VOICED_TURNS} voiced turns, too few for a 5% rate to mean anything` }
    }
    return { name, status: 'PASS', detail }
  })()

  const latencyGate = (name: string, limit: number, pick: (values: number[]) => number | null): Gate => {
    const value = pick(timed)
    if (value === null) return { name, status: 'FAIL', detail: 'no timed turns' }
    const atLeast = pick([...timed, ...bounds])!
    const missing = voiced.length - timed.length
    const detail =
      `${value} ms over ${timed.length} timed turns` +
      (missing > 0 ? `; ${missing} voiced turn(s) had no reply sound (${bounds.length} with a waited-at-least time), counting those at least ${atLeast} ms` : '')
    if (value > limit || atLeast > limit) return { name, status: 'FAIL', detail }
    return { name, status: missing > 0 ? 'CHECK' : 'PASS', detail }
  }

  const gates: Gate[] = [
    selfTrigger,
    cutOffGate,
    latencyGate('End of speech to first sound, median 1.5 s or less', GATES.maxMedianMs, median),
    latencyGate('End of speech to first sound, 95th percentile 3 s or less', GATES.maxP95Ms, (values) => percentile(values, 0.95)),
  ]

  return {
    turns: entries.length,
    voicedTurns: voiced.length,
    timedTurns: timed.length,
    boundedTurns: bounds.length,
    medianMs,
    p95Ms,
    atLeastMedianMs,
    atLeastP95Ms,
    cutOffs,
    cutOffRate,
    unplannedCutOffs: Math.max(0, cutOffs - pauses),
    deliberatePauses: pauses,
    interruptions,
    buttonInterrupts,
    startSuspects,
    echoSuspects,
    duringSoundTurns,
    justAfterSoundTurns,
    echoChecked: checked.length,
    recognizers,
    droppedEntries: Math.max(0, total - entries.length),
    deliberate,
    gates,
  }
}

export function formatDeviceReport(report: DeviceReport): string {
  const lines = [`turns: ${report.turns}`, `voiced turns: ${report.voicedTurns}`, `turns with a measured first sound: ${report.timedTurns}`]
  lines.push(`recognizer per voiced turn: ${Object.entries(report.recognizers).map(([kind, count]) => `${kind} ${count}`).join(', ') || 'none'}`)
  if (report.droppedEntries > 0) {
    lines.push(`NOTE: the session counted ${report.turns + report.droppedEntries} turns but keeps only the last 200 entries; ${report.droppedEntries} earlier turns are not in this report.`)
  }
  lines.push(
    `end of speech to first sound: median ${report.medianMs ?? '-'} ms, p95 ${report.p95Ms ?? '-'} ms`,
    `  counting ${report.boundedTurns} turn(s) with no reply sound at the least they waited: median at least ${report.atLeastMedianMs ?? '-'} ms, p95 at least ${report.atLeastP95Ms ?? '-'} ms`,
    `cut-offs: ${report.cutOffs}${report.cutOffRate === null ? '' : ` (${(report.cutOffRate * 100).toFixed(1)}%)`}; deliberate pauses made: ${report.deliberatePauses}, cut-offs beyond them: ${report.unplannedCutOffs}`,
    `interruptions by speech: ${report.interruptions.length} (deliberate: ${report.deliberate}), by button: ${report.buttonInterrupts}`
  )
  for (const item of report.interruptions) {
    const flag = item.overlap >= SUSPECT_SHARE ? '  <- check by ear' : ''
    lines.push(`  "${item.words}"  share of words the coach had voiced: ${item.overlap.toFixed(2)}${flag}`)
  }
  lines.push(
    `answers that began while the coach was sounding: ${report.duringSoundTurns}; within ${ECHO_GRACE_MS} ms after it: ${report.justAfterSoundTurns}; of those, with half or more of the words the coach's own: ${report.echoSuspects} (of ${report.echoChecked} checked)`
  )
  for (const item of report.startSuspects) {
    const flag = item.overlap >= SUSPECT_SHARE ? '  <- check by ear' : ''
    lines.push(`  ${item.during ? 'during' : 'just after'}: "${item.text}"  share: ${item.overlap.toFixed(2)}${flag}`)
  }
  lines.push('', ...report.gates.map((gate) => `${gate.status}  ${gate.name}  (${gate.detail})`))
  return lines.join('\n')
}
