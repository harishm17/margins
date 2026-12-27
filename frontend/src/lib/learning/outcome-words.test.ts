import assert from 'node:assert/strict'
import test from 'node:test'
import { outcomeLabel, withoutVerdict } from './outcome-words'

// Spec 18.3: "I don't know" is a fine answer, so it never reads as a mistake, even when the grade also says wrong.
test('"I don\'t know" wins over every grade and never reads as a mistake', () => {
  for (const graded of [{}, { correct: true }, { partly: true }]) {
    assert.equal(outcomeLabel({ ...graded, idk: true }), "Here's what to learn")
    assert.equal(outcomeLabel({ ...graded, idk: true }, 'short'), 'To learn')
  }
  assert.equal(outcomeLabel({ correct: true }), 'Correct')
  assert.equal(outcomeLabel({ partly: true }), 'Partly')
  assert.equal(outcomeLabel({}), 'Not quite')
})

test('a verdict is cut only when it is a sentence of its own at the start', () => {
  assert.equal(withoutVerdict('Right. BFS visits near rooms first.'), 'BFS visits near rooms first.')
  assert.equal(withoutVerdict('Not quite. think about the queue'), 'Think about the queue')
  for (const kept of ['No vertex is visited twice.', 'Right-hand sides differ.', 'Not quite.', 'Correct answers use a queue.', 'No. of comparisons is n - 1.', 'No. It has an odd cycle.', 'Yes. Every tree is bipartite.']) assert.equal(withoutVerdict(kept), kept)
})
