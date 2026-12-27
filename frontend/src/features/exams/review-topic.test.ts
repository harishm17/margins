import test from 'node:test'
import assert from 'node:assert/strict'
import { chooseReviewTopic } from './review-topic'

type Kind = 'graded' | 'ungraded' | 'blank' | 'no page'

/** Topics in the page's order, weakest first: [id, percent, kind]. */
function choose(...rows: [string, number, Kind][]) {
  const { topic, because } = chooseReviewTopic({
    topics: rows.map(([id, percent, kind]) => ({ topicId: id, topicName: id, percent, linkable: kind !== 'no page' })),
    questions: rows.map(([id, , kind]) => ({ topicId: id, topicName: id, studentAnswer: kind === 'blank' ? null : 'x', needsReview: kind === 'ungraded' })),
  })
  return [topic?.topicId ?? null, because]
}

test('the topic to review first, and what is claimed about it', () => {
  assert.deepEqual(choose(['a', 10, 'graded'], ['b', 50, 'graded']), ['a', 'weakest'])
  assert.deepEqual(choose(['a', 0, 'ungraded'], ['b', 40, 'graded'], ['c', 80, 'graded']), ['b', 'weakest_graded'])
  assert.deepEqual(choose(['a', 0, 'blank'], ['b', 40, 'graded']), ['b', 'weakest'])
  assert.deepEqual(choose(['a', 0, 'ungraded'], ['b', 0, 'blank']), ['b', 'blank'])
  assert.deepEqual(choose(['a', 0, 'ungraded'], ['b', 100, 'graded']), ['a', 'start'])
  assert.deepEqual(choose(['a', 50, 'graded'], ['b', 50, 'graded']), ['a', 'start'])
  // A lower graded topic has no page to open: the one offered is not the weakest.
  assert.deepEqual(choose(['a', 10, 'no page'], ['b', 50, 'graded']), ['b', 'start'])
  assert.deepEqual(choose(['a', 100, 'graded']), [null, null])
})
