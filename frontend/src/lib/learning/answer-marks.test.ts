import test from 'node:test'
import assert from 'node:assert/strict'
import { markAnswer } from './answer-marks'

const ANSWER = 'You classify each edge when you explore it. A back edge goes to a descendant.'

test('quotes that are in the answer are marked where they stand, and the words are unchanged', () => {
  const runs = markAnswer(ANSWER, [
    { quote: 'A back edge goes to a descendant', mark: 'wrong' },
    { quote: 'You classify each edge when you explore it', mark: 'right' },
    // Two ideas covered by the same words are one mark.
    { quote: 'You classify each edge when you explore it', mark: 'right' },
  ])
  assert.deepEqual(runs, [
    { text: 'You classify each edge when you explore it', mark: 'right' },
    { text: '. ', mark: null },
    { text: 'A back edge goes to a descendant', mark: 'wrong' },
    { text: '.', mark: null },
  ])
})

test('one quote that is not exactly in the answer, or two that overlap, leave the whole answer unmarked', () => {
  assert.equal(markAnswer(ANSWER, [{ quote: 'You classify each edge', mark: 'right' }, { quote: 'a back edge goes to a descendant', mark: 'wrong' }]), null)
  assert.equal(markAnswer(ANSWER, [{ quote: 'classify each edge when', mark: 'right' }, { quote: 'edge when you explore', mark: 'wrong' }]), null)
  assert.equal(markAnswer(ANSWER, [{ quote: 'A back edge', mark: 'right' }, { quote: 'A back edge', mark: 'wrong' }]), null)
})
