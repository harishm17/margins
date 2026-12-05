/**
 * The phone-test gates, computed from one session's stored metrics (docs/voice-device-test.md).
 * Pure arithmetic over the entries the browser posted; scripts/voice-device-report.ts only reads the row and prints.
 */

export type ReportEntry = {
  endpointWaitMs?: number
  endOfSpeechToSoundMs?: number
  cutOff?: boolean
  interrupts?: number
  interruptTrigger?: { words: string; overlap: number }
}

export const GATES = { maxCutOffRate: 0.05, maxMedianMs: 1500, maxP95Ms: 3000 }
/** Deliberate interruptions per session, as docs/voice-device-test.md asks. */
export const DELIBERATE_INTERRUPTIONS = 2
/** At this share of the heard words found in the coach's sentence, an interruption looks like the coach hearing itself. */
export const SUSPECT_SHARE = 0.5

export type DeviceReport = {
  turns: number
  /** Turns the student spoke (a typed turn has no wait). */
  voicedTurns: number
  /** Voiced turns where a reply sound was measured. */
  timedTurns: number
  medianMs: number | null
  p95Ms: number | null
  cutOffs: number
  cutOffRate: number | null
  /** Barge-ins by recognised words; the button is counted apart. */
  interruptions: { words: string; overlap: number }[]
  buttonInterrupts: number
  /** Turns the session counted but no longer stores (the route keeps the last 200). */
  droppedEntries: number
  /** How many interruptions by speech the tester made on purpose. */
  deliberate: number
  gates: Gate[]
}

export type GateStatus = 'PASS' | 'FAIL' | 'CHECK'
export type Gate = { name: string; status: GateStatus; detail: string }

/** Nearest-rank percentile: the smallest value with at least p of the values at or below it. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

const status = (pass: boolean): GateStatus => (pass ? 'PASS' : 'FAIL')

export function buildDeviceReport(entries: ReportEntry[], total: number = entries.length, deliberate: number = DELIBERATE_INTERRUPTIONS): DeviceReport {
  const voiced = entries.filter((entry) => entry.endpointWaitMs !== undefined || entry.cutOff !== undefined)
  const sounds = voiced.flatMap((entry) => (entry.endOfSpeechToSoundMs === undefined ? [] : [entry.endOfSpeechToSoundMs]))
  const medianMs = percentile(sounds, 0.5)
  const p95Ms = percentile(sounds, 0.95)
  const cutOffs = voiced.filter((entry) => entry.cutOff === true).length
  const cutOffRate = voiced.length > 0 ? cutOffs / voiced.length : null
  const interruptions = entries.flatMap((entry) => (entry.interruptTrigger ? [entry.interruptTrigger] : []))
  const buttonInterrupts = entries.filter((entry) => (entry.interrupts ?? 0) > 0 && !entry.interruptTrigger).length
  const suspected = interruptions.filter((item) => item.overlap >= SUSPECT_SHARE)

  // The tester makes a known number of deliberate interruptions; any more than that were the coach cutting itself off.
  // The report cannot hear which ones were deliberate, so a surplus or a suspect is "CHECK", never a silent PASS.
  const selfTrigger: Gate = (() => {
    const surplus = interruptions.length - deliberate
    if (suspected.length === 0 && surplus <= 0) {
      return { name: 'Self-triggered turns: 0', status: 'PASS', detail: `${interruptions.length} interruption(s) by speech, ${deliberate} deliberate, none repeating the coach` }
    }
    const reasons = [
      ...(surplus > 0 ? [`${interruptions.length} by speech but ${deliberate} deliberate`] : []),
      ...(suspected.length > 0 ? [`judge by ear: ${suspected.map((item) => `"${item.words}" (${item.overlap.toFixed(2)})`).join(', ')}`] : []),
    ]
    return { name: 'Self-triggered turns: 0', status: 'CHECK', detail: reasons.join('; ') }
  })()

  const gates: Gate[] = [
    selfTrigger,
    {
      name: 'Cut-offs under 5% of voiced turns',
      status: status(cutOffRate !== null && cutOffRate < GATES.maxCutOffRate),
      detail: cutOffRate === null ? 'no voiced turns' : `${cutOffs} of ${voiced.length} (${(cutOffRate * 100).toFixed(1)}%)`,
    },
    {
      name: 'End of speech to first sound, median 1.5 s or less',
      status: status(medianMs !== null && medianMs <= GATES.maxMedianMs),
      detail: medianMs === null ? 'no timed turns' : `${medianMs} ms over ${sounds.length} turns`,
    },
    {
      name: 'End of speech to first sound, 95th percentile 3 s or less',
      status: status(p95Ms !== null && p95Ms <= GATES.maxP95Ms),
      detail: p95Ms === null ? 'no timed turns' : `${p95Ms} ms over ${sounds.length} turns`,
    },
  ]

  return {
    turns: entries.length,
    voicedTurns: voiced.length,
    timedTurns: sounds.length,
    medianMs,
    p95Ms,
    cutOffs,
    cutOffRate,
    interruptions,
    buttonInterrupts,
    droppedEntries: Math.max(0, total - entries.length),
    deliberate,
    gates,
  }
}

export function formatDeviceReport(report: DeviceReport): string {
  const lines = [`turns: ${report.turns}`, `voiced turns: ${report.voicedTurns}`, `turns with a measured first sound: ${report.timedTurns}`]
  if (report.droppedEntries > 0) {
    lines.push(`NOTE: the session counted ${report.turns + report.droppedEntries} turns but keeps only the last 200 entries; ${report.droppedEntries} earlier turns are not in this report.`)
  }
  lines.push(
    `end of speech to first sound: median ${report.medianMs ?? '-'} ms, p95 ${report.p95Ms ?? '-'} ms`,
    `cut-offs: ${report.cutOffs}${report.cutOffRate === null ? '' : ` (${(report.cutOffRate * 100).toFixed(1)}%)`}`,
    `interruptions by speech: ${report.interruptions.length} (deliberate: ${report.deliberate}), by button: ${report.buttonInterrupts}`
  )
  for (const item of report.interruptions) {
    const flag = item.overlap >= SUSPECT_SHARE ? '  <- check by ear' : ''
    lines.push(`  "${item.words}"  share of words in the coach's sentence: ${item.overlap.toFixed(2)}${flag}`)
  }
  lines.push('', ...report.gates.map((gate) => `${gate.status}  ${gate.name}  (${gate.detail})`))
  return lines.join('\n')
}
