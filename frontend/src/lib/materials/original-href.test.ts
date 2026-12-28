import test from 'node:test'
import assert from 'node:assert/strict'
import { originalHref } from './original-href'

test('a PDF source opens at the first page of its range', () => {
  assert.equal(originalHref({ materialId: 'm1', filename: 'algorithms.pdf', pageStart: 1 }), '/api/materials/m1/file#page=1')
  assert.equal(originalHref({ materialId: 'm1', filename: 'algorithms.PDF', pageStart: 7 }), '/api/materials/m1/file#page=7')
})

