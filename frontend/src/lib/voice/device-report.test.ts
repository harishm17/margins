import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDeviceReport, formatDeviceReport, percentile } from './device-report'

describe('buildDeviceReport', () => {
  it('computes the phone-test gates from a session: median, p95, cut-off rate, interruptions', () => {
    const entries = [
      ...[900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 2900].map((ms) => ({ endpointWaitMs: 1200, cutOff: false, endOfSpeechToSoundMs: ms })),
      { endpointWaitMs: 1200, cutOff: true, interrupts: 1, interruptTrigger: { words: 'wait no', overlap: 0 } },
      {}, // a typed turn
    ]
    const report = buildDeviceReport(entries)
    assert.equal(report.turns, 12)
    assert.equal(report.voicedTurns, 11)
    assert.equal(report.medianMs, 1300)
    assert.equal(report.p95Ms, 2900)
    assert.equal(report.cutOffs, 1)
    assert.deepEqual(report.interruptions, [{ words: 'wait no', overlap: 0 }])
    // 1 of 11 voiced turns is 9%: over the 5% gate; the timings pass.
    assert.deepEqual(report.gates.map((gate) => gate.status), ['PASS', 'FAIL', 'PASS', 'PASS'])
  })

  it('does not suspect a deliberate interruption that shares one common word with the coach (the bug: any shared word failed the gate)', () => {
    const entry = (words: string, overlap: number) => ({ endpointWaitMs: 1000, cutOff: false, interrupts: 1, interruptTrigger: { words, overlap } })
    const deliberate = buildDeviceReport([entry('wait what is that', 0.25), entry('sorry I did not follow', 0)])
    assert.equal(deliberate.gates[0].status, 'PASS')
  })

  it('asks for a check when an interruption echoes the coach, or there are more than the deliberate number', () => {
    const entry = (words: string, overlap: number) => ({ endpointWaitMs: 1000, cutOff: false, interrupts: 1, interruptTrigger: { words, overlap } })
    const echo = buildDeviceReport([entry('hash table maps keys', 1), entry('wait no', 0)])
    assert.equal(echo.gates[0].status, 'CHECK')
    assert.match(echo.gates[0].detail, /"hash table maps keys" \(1\.00\)/)
    const surplus = buildDeviceReport([entry('wait no', 0), entry('why is that', 0.25), entry('one more thing', 0)])
    assert.equal(surplus.gates[0].status, 'CHECK')
    assert.match(surplus.gates[0].detail, /3 by speech but 2 deliberate/)
    // The tester says how many were on purpose.
    assert.equal(buildDeviceReport([entry('wait no', 0), entry('why is that', 0.25), entry('one more thing', 0)], 3, 3).gates[0].status, 'PASS')
  })

  it('fails with no data, and says when old entries were dropped', () => {
    const empty = buildDeviceReport([], 250)
    assert.deepEqual(empty.gates.map((gate) => gate.status), ['PASS', 'FAIL', 'FAIL', 'FAIL'])
    assert.match(formatDeviceReport(empty), /keeps only the last 200 entries; 250 earlier/)
  })

  it('takes the nearest-rank percentile', () => {
    assert.equal(percentile([5, 1, 3], 0.5), 3)
    assert.equal(percentile([], 0.5), null)
  })
})
