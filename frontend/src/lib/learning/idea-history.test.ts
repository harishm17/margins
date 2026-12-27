import assert from 'node:assert/strict'
import test from 'node:test'
import { pastSittings, type PastAnswer } from './idea-history'

const answer = (day: number, sessionKey: string, over: Partial<PastAnswer> = {}): PastAnswer => ({
  source: 'quiz',
  score: 1,
  assistance: 0,
  sessionKey,
  createdAt: new Date(Date.UTC(2026, 10, day)),
  metadata: {},
  ...over,
})

test('an idea answered in one sitting has no history yet', () => {
  assert.deepEqual(pastSittings([answer(1, 'a'), answer(1, 'a', { score: 0 }), answer(2, 'w', { source: 'warmup' }), answer(3, 'i', { source: 'implicit' })]), [])
})

test('each sitting counts once: a miss outweighs a right answer, and "I don\'t know" is a miss, not help', () => {
  const sittings = pastSittings([
    answer(4, 'd'),
    answer(1, 'a', { assistance: 1, score: 0, metadata: { idk: true } }),
    answer(2, 'b', { score: 0 }),
    answer(2, 'b'),
    answer(3, 'c', { assistance: 1, score: 0, metadata: { maxRung: 2 } }),
  ])
  assert.deepEqual(sittings.map((sitting) => sitting.result), ['missed', 'help', 'own'])
})
