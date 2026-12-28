import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { endOfTurnWaitMs } from './end-of-turn'

describe('endOfTurnWaitMs', () => {

  it('adds 1.5 s when the last word is a continuation word', () => {
    assert.equal(endOfTurnWaitMs({ listenFor: 'short_answer', text: 'it is a tree and' }), 2700)
    assert.equal(endOfTurnWaitMs({ listenFor: 'prediction', text: 'I think it grows because' }), 3000)
    // Punctuation and case on the last word are ignored.
    assert.equal(endOfTurnWaitMs({ listenFor: 'short_answer', text: 'It is slow, But.' }), 2700)
    assert.equal(endOfTurnWaitMs({ listenFor: 'short_answer', text: 'it is slow' }), 1200)
    // A continuation word that is not last does not extend the wait.
    assert.equal(endOfTurnWaitMs({ listenFor: 'short_answer', text: 'the answer is seven' }), 1200)
  })

})
