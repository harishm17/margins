import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONFIDENCE_LEVELS, CONFIDENCE_WORDS, QUIZ_RATING } from './calibration'

test('a whole quiz is rated with the same four words as a question, stored on the 1 to 5 the review date reads', () => {
  assert.deepEqual(CONFIDENCE_LEVELS.map((level) => CONFIDENCE_WORDS[level.id]), ['Guessing', 'Unsure', 'Fairly sure', 'Certain'])
  assert.deepEqual(CONFIDENCE_LEVELS.map((level) => QUIZ_RATING[level.id]), [1, 2, 4, 5])
  // The route's rule: 1 and 2 bring the review back tomorrow, so Guessing and Unsure do; the others do not.
  assert.ok(QUIZ_RATING.guess <= 2 && QUIZ_RATING.unsure <= 2 && QUIZ_RATING.fairly > 2 && QUIZ_RATING.certain > 2)
})
