import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDeviceReport, formatDeviceReport, percentile } from './device-report'

describe('buildDeviceReport', () => {
  it('computes the phone-test gates from a session: median, p95, cut-off rate, interruptions', () => {
    const entries = [
      ...[900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 2900].map((ms) => ({ endpointWaitMs: 1200, cutOff: false, endOfSpeechToSoundMs: ms })),
      { endpointWaitMs: 1200, cutOff: true, interrupts: 1, interruptTrigger: { words: 'wait no', overlapped: false } },
      {}, // a typed turn
    ]
    const report = buildDeviceReport(entries)
    assert.equal(report.turns, 12)
    assert.equal(report.voicedTurns, 11)
    assert.equal(report.medianMs, 1300)
    assert.equal(report.p95Ms, 2900)
    assert.equal(report.cutOffs, 1)
    assert.deepEqual(report.interruptions, [{ words: 'wait no', overlapped: false }])
    // 1 of 11 voiced turns is 9%: over the 5% gate; the timings pass.
    assert.deepEqual(report.gates.map((gate) => gate.pass), [true, false, true, true])
  })

  it('fails a self-trigger, fails with no data, and says when old entries were dropped', () => {
    const echo = buildDeviceReport([{ endpointWaitMs: 1000, cutOff: false, endOfSpeechToSoundMs: 1000, interruptTrigger: { words: 'hash table', overlapped: true } }])
    assert.equal(echo.gates[0].pass, false)
    const empty = buildDeviceReport([], 250)
    assert.deepEqual(empty.gates.map((gate) => gate.pass), [true, false, false, false])
    assert.match(formatDeviceReport(empty), /keeps only the last 200 entries; 250 earlier/)
  })

  it('takes the nearest-rank percentile', () => {
    assert.equal(percentile([5, 1, 3], 0.5), 3)
    assert.equal(percentile([], 0.5), null)
  })
})
