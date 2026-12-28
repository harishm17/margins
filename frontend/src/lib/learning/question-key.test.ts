import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { questionKey } from './question-key'

type Pair = { why: string; a: string; b: string; same: boolean }

// The AI service's suite reads the same list (tests/test_pr16_leak_refill.py), so the two copies of the rule cannot drift.
const PAIRS = path.resolve(__dirname, '../../../../ai-service/tests/fixtures/question_pairs.json')

for (const { why, a, b, same } of JSON.parse(readFileSync(PAIRS, 'utf8')) as Pair[]) {
  test(`${same ? 'one question' : 'two questions'}: ${why}`, () => {
    assert.equal(questionKey({ question_text: a }) === questionKey({ question_text: b }), same)
  })
}
