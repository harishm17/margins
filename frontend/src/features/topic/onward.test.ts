import assert from 'node:assert/strict'
import test from 'node:test'
import { onwardLink, practiceStart, withOnward } from './onward'

test('a detour out of practice leads back to the problem it left, or to the list once that one is finished or replaced', () => {
  const problems = [{ id: 'aa', title: 'A', done: true }, { id: 'bb', title: 'B', done: false }, { id: 'cc', title: 'C', done: false }, { id: '3', title: 'D & E', done: false }]
  const back = (id: string | null, title = '') => {
    const query = new URL(withOnward('/courses/c/topics/t?view=read&focus=k#chunk-1', 't', { view: 'practice', problem: id === null ? null : { id, title } }), 'http://x').searchParams
    const link = onwardLink('/courses/c/topics/t', query.get('then') ?? undefined, query.get('problem') ?? undefined)
    return practiceStart(new URL(link!.href, 'http://x').searchParams.get('problem') ?? undefined, problems)
  }
  assert.deepEqual(back('cc'), { index: 2 })
  // A problem that goes by its position is that problem only with its title.
  assert.deepEqual([back('3', 'D & E'), back('3', 'Replaced')], [{ index: 3 }, 'choose'])
  // Finished meanwhile, gone since practice was rewritten, a position from an old link, or none chosen: never the first open one.
  for (const id of ['aa', 'gone', '1-x9', null]) assert.equal(back(id), 'choose')
  // An address that asks for nothing opens practice as usual.
  assert.equal(practiceStart(undefined, problems), null)
})
