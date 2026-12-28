import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { missable, probeOffsets } from './devices'

describe('where a finger must land for a 44 px target (SW5)', () => {
  it('is the middle of each side of a 44 px square around the centre', () => {
    assert.deepEqual(probeOffsets(), [
      [-21.5, 0],
      [21.5, 0],
      [0, -21.5],
      [0, 21.5],
    ])
  })
})

describe('whether a finger can miss a control (SW5)', () => {
  const probe = (over: Partial<{ inside: boolean; offScreen: boolean; hitOwn: boolean }>) => ({ inside: false, offScreen: false, hitOwn: false, ...over })

  it('cannot when every probe point lands in its own box, even under a bar laid over it', () => {
    assert.equal(missable([probe({ inside: true }), probe({ inside: true }), probe({ inside: true }), probe({ inside: true })]), false)
  })

  it('cannot when a point outside the box still hits it: a wider hit area', () => {
    assert.equal(missable([probe({ hitOwn: true }), probe({ hitOwn: true }), probe({ inside: true }), probe({ inside: true })]), false)
  })

  it('cannot when a point is off the screen: the edge stops the finger', () => {
    assert.equal(missable([probe({ offScreen: true }), probe({ inside: true }), probe({ inside: true }), probe({ inside: true })]), false)
  })

  it('can when a point outside its box hits something else', () => {
    assert.equal(missable([probe({ inside: true }), probe({ inside: true }), probe({}), probe({ inside: true })]), true)
  })
})
