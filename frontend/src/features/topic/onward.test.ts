import assert from 'node:assert/strict'
import test from 'node:test'
import { onwardLink, problemParam, titleMark, withOnward } from './onward'

test('a detour out of practice leads back to the problem it left, by position and title, or to the list', () => {
  const back = (problem: { index: number; title: string } | null) => {
    const query = new URL(withOnward('/courses/c/topics/t?view=read&focus=k#chunk-1', 't', { view: 'practice', problem }), 'http://x').searchParams
    const link = onwardLink('/courses/c/topics/t', query.get('then') ?? undefined, query.get('problem') ?? undefined)
    return problemParam(new URL(link!.href, 'http://x').searchParams.get('problem') ?? undefined)
  }
  assert.deepEqual(back({ index: 2, title: 'Squares' }), { index: 2, mark: titleMark('Squares') })
  assert.notEqual(titleMark('Squares'), titleMark('Cubes'))
  assert.equal(back(null), 'choose')
  // A position alone, or anything else in the address, names no problem.
  for (const value of [undefined, '2', '-1', '2-', 'x-y']) assert.equal(problemParam(value), null)
})
