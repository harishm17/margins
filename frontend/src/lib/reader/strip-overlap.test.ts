import assert from 'node:assert/strict'
import test from 'node:test'
import { stripOverlap } from './strip-overlap'

test('whitespace differences do not hide the overlap', () => {
  const prev = 'First sentence of the chunk.\n\nSecond   sentence that repeats\nacross the boundary.'
  const next = 'Second sentence that repeats across the boundary.\n\nThird sentence is new.'
  assert.equal(stripOverlap(prev, next), 'Third sentence is new.')
})

test('a coincidence of a few characters is not an overlap', () => {
  assert.equal(stripOverlap('The result is e', 'e is the base of the natural logarithm.'), 'e is the base of the natural logarithm.')
})

test('a long repeated tail within the window is removed whole', () => {
  const shared = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ')
  const fits = shared.slice(0, 590)
  assert.equal(stripOverlap(`Start. ${fits}`, `${fits} and the rest`), 'and the rest')
})
