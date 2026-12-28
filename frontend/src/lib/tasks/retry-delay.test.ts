import test from 'node:test'
import assert from 'node:assert/strict'
import { retryDelayMs } from './retry-delay'

test('without Retry-After the delay grows with each attempt', () => {
  assert.ok(retryDelayMs(3, null) > retryDelayMs(1, null))
})

test('Retry-After wins when it is longer than the backoff', () => {
  assert.equal(retryDelayMs(1, '20'), 20_000)
  assert.equal(retryDelayMs(2, '7'), 7_000)
})

test('junk and non-positive values are ignored; the wait is capped at two minutes', () => {
  assert.equal(retryDelayMs(1, 'soon'), 250)
  assert.equal(retryDelayMs(1, '0'), 250)
  assert.equal(retryDelayMs(1, '-5'), 250)
  assert.equal(retryDelayMs(1, '99999'), 120_000)
})
