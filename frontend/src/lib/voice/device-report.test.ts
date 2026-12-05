import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDeviceReport, formatDeviceReport, median, percentile, type ReportEntry } from './device-report'

const spoken = (ms: number, extra: Partial<ReportEntry> = {}): ReportEntry => ({
  endpointWaitMs: 1200,
  cutOff: false,
  endOfSpeechToSoundMs: ms,
  recognizer: 'cloud',
  startedDuringSound: false,
  msSinceSound: 4000,
  echoLike: false,
  ...extra,
})
const interruption = (words: string, overlap: number): ReportEntry => ({
  endpointWaitMs: 1000,
  cutOff: false,
  endOfSpeechToSoundMs: 1200,
  interrupts: 1,
  interruptTrigger: { words, overlap },
  recognizer: 'cloud',
  startedDuringSound: true,
  echoLike: false,
})
const timings = (count: number) => Array.from({ length: count }, (_, i) => spoken(1000 + (i % 5) * 100))
const gateStatuses = (report: { gates: { status: string }[] }) => report.gates.map((gate) => gate.status)

describe('buildDeviceReport', () => {
  it('passes a clean session: enough turns, the deliberate interruptions heard and not echoes, every turn timed', () => {
    const report = buildDeviceReport([...timings(40), interruption('wait what is that', 0.25), interruption('sorry I did not follow', 0)])
    assert.deepEqual(gateStatuses(report), ['PASS', 'PASS', 'PASS', 'PASS'])
  })

  it('does not suspect a deliberate interruption that shares one common word with the coach (the bug: any shared word failed the gate)', () => {
    const report = buildDeviceReport([...timings(40), interruption('wait what is that', 0.25), interruption('sorry I did not follow', 0)])
    assert.equal(report.gates[0].status, 'PASS')
  })

  it('asks for a check when an interruption echoes the coach, or there are more or fewer than the deliberate number', () => {
    const base = timings(40)
    const echo = buildDeviceReport([...base, interruption('hash table maps keys', 1), interruption('wait no', 0)])
    assert.equal(echo.gates[0].status, 'CHECK')
    assert.match(echo.gates[0].detail, /"hash table maps keys" \(1\.00\)/)
    const surplus = buildDeviceReport([...base, interruption('wait no', 0), interruption('why is that', 0.25), interruption('one more thing', 0)])
    assert.match(surplus.gates[0].detail, /3 interruptions by speech but 2 deliberate/)
    // Fewer heard than made: an iPhone whose browser recognizer is off while the coach speaks must not pass.
    const deaf = buildDeviceReport([...base, interruption('wait no', 0)])
    assert.equal(deaf.gates[0].status, 'CHECK')
    assert.match(deaf.gates[0].detail, /only 1 of 2 deliberate/)
    assert.equal(buildDeviceReport([...base, interruption('wait no', 0), interruption('why is that', 0.25), interruption('one more thing', 0)], { deliberate: 3 }).gates[0].status, 'PASS')
  })

  it('checks answers that began in or just after the coach sound and read as its words, not quick honest answers, and a session with no timing evidence', () => {
    const pair = [interruption('wait no', 0), interruption('why is that', 0.25)]
    const echoed = buildDeviceReport([...timings(40), spoken(1200, { msSinceSound: 300, echoLike: true }), ...pair])
    assert.equal(echoed.gates[0].status, 'CHECK')
    assert.equal(echoed.echoSuspects, 1)
    // A quick answer that reuses the question's words is not evidence (the bug: "hash table" scored 1.0 against the question).
    const quick = buildDeviceReport([...timings(40), spoken(1200, { msSinceSound: 300, echoLike: false }), ...pair])
    assert.equal(quick.gates[0].status, 'PASS')
    // More answers began during the sound than interruptions were recorded: something other than a person began them.
    const stray = buildDeviceReport([...timings(40), spoken(1200, { startedDuringSound: true }), ...pair])
    assert.equal(stray.gates[0].status, 'CHECK')
    const strip = (entry: ReportEntry): ReportEntry => ({ ...entry, startedDuringSound: undefined })
    assert.match(buildDeviceReport([...timings(40).map(strip), ...pair.map(strip)]).gates[0].detail, /no turn carries timing evidence/)
  })

  it('leaves words that continued an answer sent too early out of the self-trigger count', () => {
    const cutOff: ReportEntry = { ...interruption('and also resizing', 0), cutOff: true }
    const report = buildDeviceReport([...timings(40), cutOff, interruption('wait no', 0), interruption('why is that', 0.25)])
    assert.equal(report.interruptions.length, 2)
    assert.equal(report.cutOffs, 1)
  })

  it('fails the cut-off gate at 5% and checks, not passes, when there are too few turns for a rate', () => {
    assert.equal(buildDeviceReport([...timings(38), spoken(1000, { cutOff: true }), spoken(1000, { cutOff: true })]).gates[1].status, 'FAIL')
    assert.equal(buildDeviceReport([...timings(39), spoken(1000, { cutOff: true })]).gates[1].status, 'PASS')
    assert.equal(buildDeviceReport(timings(20)).gates[1].status, 'CHECK')
    const pauses = buildDeviceReport([...timings(39), spoken(1000, { cutOff: true })], { pauses: 2 })
    assert.equal(pauses.unplannedCutOffs, 0)
  })

  it('does not let turns with no reply audio drop out of the latency gates (the slowest turns are the ones with none)', () => {
    const silent = (waited?: number): ReportEntry => ({ endpointWaitMs: 1200, cutOff: false, recognizer: 'cloud', startedDuringSound: false, echoLike: false, noSoundAfterMs: waited })
    const slowButMissing = buildDeviceReport([...timings(37), silent(6000), silent(7000), silent(8000)])
    // The timed turns are fast, but three turns waited at least 6 s: the 95th percentile cannot pass.
    assert.equal(slowButMissing.gates[3].status, 'FAIL')
    assert.equal(slowButMissing.boundedTurns, 3)
    // No time recorded for the missing turns: unknown, so a check.
    const unknown = buildDeviceReport([...timings(37), silent(), silent(), silent()])
    assert.deepEqual([unknown.gates[2].status, unknown.gates[3].status], ['CHECK', 'CHECK'])
  })

  it('fails with no data, says when old entries were dropped, and prints the recognizers', () => {
    const empty = buildDeviceReport([], { total: 250 })
    assert.deepEqual(gateStatuses(empty).slice(1), ['FAIL', 'FAIL', 'FAIL'])
    assert.match(formatDeviceReport(empty), /keeps only the last 200 entries; 250 earlier/)
    assert.match(formatDeviceReport(buildDeviceReport(timings(3))), /recognizer per voiced turn: cloud 3/)
  })

  it('takes the upper middle value for an even count, and the nearest-rank percentile', () => {
    assert.equal(median([1000, 2000]), 2000)
    assert.equal(median([5, 1, 3]), 3)
    assert.equal(percentile([5, 1, 3], 0.5), 3)
    assert.equal(percentile([], 0.5), null)
    // Half the turns at 1.4 s and half at 2.0 s: the median is 2.0 s, which fails the 1.5 s gate.
    const half = buildDeviceReport([...Array.from({ length: 20 }, () => spoken(1400)), ...Array.from({ length: 20 }, () => spoken(2000))])
    assert.equal(half.medianMs, 2000)
    assert.equal(half.gates[2].status, 'FAIL')
  })
})
