import test from 'node:test'
import assert from 'node:assert/strict'
import { autoStartDecision, autoStartRequest, prefetchRequest, type AutoStartInput } from './auto-start'
import { runningByKind } from './types'

const base: AutoStartInput = {
  preparing: true,
  activeChecked: true,
  alreadyStarted: false,
  notesPresent: false,
  notesRunning: false,
}

test('a topic opened without notes starts them', () => {
  assert.equal(autoStartDecision(base), 'start')
})

test('a notes job that is already running is followed, not duplicated (a refresh mid-write)', () => {
  assert.equal(autoStartDecision({ ...base, notesRunning: true }), 'skip')
})

test('it starts once per page: after the first request it only waits for it', () => {
  assert.equal(autoStartDecision({ ...base, alreadyStarted: true }), 'wait')
})

test('a topic with a failed attempt, or one the student dismissed, is not restarted', () => {
  assert.equal(autoStartDecision({ ...base, preparing: false }), 'skip')
})

test('nothing is started while AI is unavailable or the allowance is used', () => {
  assert.equal(autoStartDecision({ ...base, aiBlocked: true }), 'skip')
})

test('auto start requests concepts on first open', () => {
  assert.deepEqual(autoStartRequest(), {
    contentType: 'concepts',
    preferences: { prepare_rest: true, only_if_missing: true },
  })
})

test('a topic\'s jobs running together each show under their own kind, and preparation shows as the notes only until notes run', () => {
  const job = (done = false) => ({ done })
  // Concepts and the four writers at once: no job replaces another, and the notes show their own job, not the concepts.
  const together = { concepts: job(), warmup: job(), section_notes: job(), solved_examples: job(), interactive_examples: job() }
  const view = runningByKind(together)
  assert.deepEqual(Object.keys(view).sort(), ['examples', 'notes', 'practice'])
  assert.equal(view.notes, together.section_notes)
  // Before the notes job exists, the running preparation job stands for the notes; a finished one shows nothing.
  assert.equal(runningByKind({ concepts: job() }).notes?.done, false)
  assert.equal(runningByKind({ concepts: job(true), solved_examples: job() }).notes, undefined)
  // A finished job stays shown as finished next to a sibling that is still being written.
  assert.deepEqual(runningByKind({ section_notes: job(true), topic_quiz: job() }), { notes: job(true), quiz: job() })
})
