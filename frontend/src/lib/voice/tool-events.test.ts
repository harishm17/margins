import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { eventsForToolOutput } from './tool-events'

describe('eventsForToolOutput', () => {
  it('a question becomes a question event with options for multiple choice', () => {
    const events = eventsForToolOutput(
      'get_next_question',
      {
        done: false,
        question_index: 3,
        question: {
          question_text: 'Which?',
          question_type: 'multiple_choice',
          options: [{ id: 'A', text: 'One' }, { id: 'B', text: 'Two' }],
          concepts_tested: ['x'],
        },
      },
      10
    )
    assert.deepEqual(events, [
      {
        type: 'question',
        index: 3,
        total: 10,
        text: 'Which?',
        questionType: 'multiple_choice',
        options: [{ id: 'A', text: 'One' }, { id: 'B', text: 'Two' }],
      },
    ])
  })

  it('a finished drill becomes session_complete, from either tool', () => {
    assert.deepEqual(eventsForToolOutput('get_next_question', { done: true, message: 'Drill complete.' }, 4), [{ type: 'session_complete' }])
    assert.deepEqual(eventsForToolOutput('record_answer', { done: true, message: 'Drill complete.' }, 4), [{ type: 'session_complete' }])
  })

  it('a graded answer becomes an evaluation', () => {
    assert.deepEqual(
      eventsForToolOutput('record_answer', { is_correct: true, score: 0.8, feedback: { comment: 'Nice', explanation: 'Because' } }, 4),
      [{ type: 'evaluation', isCorrect: true, score: 0.8, comment: 'Nice', explanation: 'Because' }]
    )
  })

  it('errors and unknown tools produce no events', () => {
    assert.deepEqual(eventsForToolOutput('record_answer', { error: 'Grading is unavailable' }, 4), [])
    assert.deepEqual(eventsForToolOutput('get_hint', { error: 'Question not found' }, 4), [])
    assert.deepEqual(eventsForToolOutput('mystery', { hint: 'x' }, 4), [])
  })
})

