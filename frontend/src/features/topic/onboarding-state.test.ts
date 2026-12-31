import assert from 'node:assert/strict'
import test from 'node:test'
import { saveCardClosed } from './onboarding-state'

test('a failed save is retried once and succeeds', async () => {
  let calls = 0
  const ok = await saveCardClosed(async () => {
    calls++
    if (calls === 1) throw new Error('network')
  })
  assert.equal(ok, true)
  assert.equal(calls, 2)
})
