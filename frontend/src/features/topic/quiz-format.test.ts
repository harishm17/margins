import assert from 'node:assert/strict'
import test from 'node:test'
import { formatAnswer, formatKey } from './quiz-format'

const mc = {
  question_type: 'multiple_choice' as const,
  question_text: 'Q',
  points: 2,
  options: [
    { id: 'A', text: 'O(V)' },
    { id: 'B', text: 'O(V + E)' },
  ],
}

test('multiple choice answers show the option text', () => {
  assert.equal(formatAnswer(mc, 'B'), 'B. O(V + E)')
  assert.equal(formatAnswer(mc, 'z'), 'z')
  assert.equal(formatKey(mc, 'A'), 'A. O(V)')
})
