import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conceptRecallScores, type ScoredClaim } from './recall-scores'

const claim = (conceptId: string, verdict: ScoredClaim['verdict'], extra: Partial<ScoredClaim> = {}): ScoredClaim => ({ conceptId, verdict, ...extra })

test('concept score is mean of claim verdicts', () => {
  const scores = conceptRecallScores([
    claim('a', 'covered'),
    claim('a', 'partial'),
    claim('a', 'missing'),
    claim('a', 'covered'),
    claim('b', 'incorrect', { kind: 'careless' }),
    claim('c', 'covered'),
    claim('c', 'covered'),
  ])
  assert.deepEqual(
    scores.map((s) => [s.conceptId, s.score]),
    [
      ['a', 0.625],
      ['b', 0],
      ['c', 1],
    ]
  )
})

test('incorrect sets misconception', () => {
  const [score] = conceptRecallScores([
    claim('a', 'covered'),
    claim('a', 'incorrect', { misconception: 'A new key overwrites the old one', kind: 'misconception' }),
  ])
  assert.equal(score.missKind, 'misconception')
  assert.equal(score.misconception, 'A new key overwrites the old one')
  // An incorrect claim without a stated kind is a misconception.
  const [unstated] = conceptRecallScores([claim('a', 'incorrect', { misconception: 'Keys never collide' })])
  assert.equal(unstated.missKind, 'misconception')
})

test('the strongest kind of miss names the concept: misconception, then discrimination, then the rest', () => {
  const kinds = (...list: NonNullable<ScoredClaim['kind']>[]) =>
    conceptRecallScores(list.map((kind) => claim('a', 'incorrect', { kind, misconception: `idea ${kind}` })))[0]
  assert.equal(kinds('execution', 'misconception', 'discrimination').missKind, 'misconception')
  assert.equal(kinds('careless', 'discrimination').missKind, 'discrimination')
  assert.equal(kinds('execution', 'careless').missKind, 'execution')
  assert.equal(kinds('careless').missKind, 'careless')
  // The wrong idea comes from the claim that named the kind.
  assert.equal(kinds('careless', 'discrimination').misconception, 'idea discrimination')
})

