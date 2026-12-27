import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { groupByConcept } from './recall-shared'

const missed = (conceptName: string, claimId = conceptName) => ({ claimId, conceptName, pointer: 'p' })

describe('groupByConcept', () => {
  it('names each idea once, in the order met', () => {
    const groups = groupByConcept([missed('B', '1'), missed('A', '2'), missed('B', '3')])
    assert.deepEqual(groups.map((g) => [g.conceptName, g.items.length]), [['B', 2], ['A', 1]])
  })
})
