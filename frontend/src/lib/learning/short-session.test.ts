import test from 'node:test'
import assert from 'node:assert/strict'
import { shortSessionPlan, type ShortSessionState } from './short-session'

const read = new Date('2026-10-20T10:00:00Z')

const state = (overrides: Partial<ShortSessionState> = {}): ShortSessionState => ({
  courseId: 'c1',
  due: 0,
  currentTopic: { id: 't1', readAt: null, recallAt: null },
  ai: 'up',
  ...overrides,
})

test('otherwise a four-question mini quiz', () => {
  const plan = shortSessionPlan(state())
  assert.ok(plan)
  assert.equal(plan.kind, 'mini_quiz')
  assert.equal(plan.limit, 4)
  assert.equal(plan.retestCap, 0)
  // A topic that is read and recalled also gets the mini quiz.
  assert.equal(shortSessionPlan(state({ currentTopic: { id: 't1', readAt: read, recallAt: read } }))?.kind, 'mini_quiz')
})

test('due concepts come before a recall card', () => {
  assert.equal(shortSessionPlan(state({ due: 1, currentTopic: { id: 't1', readAt: read, recallAt: null } }))?.kind, 'review')
})

test('nothing due and no current topic offers nothing', () => {
  assert.equal(shortSessionPlan(state({ currentTopic: null })), null)
})

