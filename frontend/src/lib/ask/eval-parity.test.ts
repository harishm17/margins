import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { ASK_PARITY_FIXTURE, ASK_PARITY_SCENARIOS, askParityFixture, loadAskScenarios } from './eval-parity-files'

// The Ask eval (evals/tutoring) mirrors this logic in Python. The fixture is what the real logic does over the
// eval's scenarios; evals/tutoring/test_ask_state.py asserts the mirror reproduces it. When this fails, run
// `npx tsx scripts/ask-parity-fixture.ts` and then the eval's tests.
test('the Ask logic over the eval scenarios equals the committed parity fixture', () => {
  const scenarios = loadAskScenarios(ASK_PARITY_SCENARIOS)
  assert.ok(scenarios.length >= 50)
  const actual = JSON.parse(JSON.stringify(askParityFixture(scenarios)))
  const expected = JSON.parse(fs.readFileSync(ASK_PARITY_FIXTURE, 'utf8'))
  assert.deepEqual(actual, expected)
})

