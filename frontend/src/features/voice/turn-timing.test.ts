import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildMetrics, buildTiming, emptyClock, type TurnClock } from './turn-timing'

const clock = (patch: Partial<TurnClock>): TurnClock => ({ ...emptyClock(), start: 1000, ...patch })

describe('buildTiming', () => {
  it('measures from the request to the first event, sentence and audio', () => {
    const timing = buildTiming(clock({ endpointWaitMs: 1203.4, firstEvent: 1180.2, firstSentence: 2950.7, firstSpeak: 3300 }))
    assert.deepEqual(timing, {
      endpointWaitMs: 1203,
      requestToFirstEventMs: 180,
      requestToFirstSentenceMs: 1951,
      requestToFirstAudioMs: 2300,
      interrupted: false,
    })
    // It also says when the student interrupted.
    assert.equal(buildTiming(clock({ interrupted: true })).interrupted, true)
  })

  it('leaves out what was not measured: a typed answer has no wait, a muted coach has no audio', () => {
    assert.deepEqual(buildTiming(clock({ firstEvent: 1100, firstSentence: 1500 })), {
      requestToFirstEventMs: 100,
      requestToFirstSentenceMs: 500,
      interrupted: false,
    })
  })

})

describe('buildMetrics', () => {
  it('fills the first-token, first-audio and total times, the speech time, the tool time and the interrupt count', () => {
    const metrics = buildMetrics(
      clock({ firstText: 1900, firstSpeak: 2400, doneAt: 3100, speechMs: 4200.4, workingAt: 1150, afterWorkingAt: 1850, interrupted: true })
    )
    assert.deepEqual(metrics, { ttftMs: 900, ttfaMs: 1400, responseMs: 2100, speechMs: 4200, toolLatencyMs: 700, interrupts: 1 })
  })

  it('measures a spoken turn from the last word to the first reply audio, and flags a cut-off and what triggered an interruption', () => {
    const metrics = buildMetrics(
      clock({ lastWordAt: 200, endpointWaitMs: 1200.2, firstSpeak: 2000, cutOff: true, interruptTrigger: { words: 'wait no', overlapped: false }, interrupted: true })
    )
    assert.deepEqual(metrics, {
      ttfaMs: 1000,
      interrupts: 1,
      endpointWaitMs: 1200,
      cutOff: true,
      endOfSpeechToSoundMs: 1800,
      interruptTrigger: { words: 'wait no', overlapped: false },
    })
  })

  it('leaves the spoken-turn fields out for a typed turn, and the sound time out when no reply audio played', () => {
    assert.deepEqual(buildMetrics(clock({ firstSpeak: 1500 })), { ttfaMs: 500 })
    assert.deepEqual(buildMetrics(clock({ lastWordAt: 200, endpointWaitMs: 1000 })), { endpointWaitMs: 1000, cutOff: false })
  })

})
