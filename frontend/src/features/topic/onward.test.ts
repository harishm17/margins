import assert from 'node:assert/strict'
import test from 'node:test'
import { onwardLink, practiceStart, withOnward } from './onward'

test('a detour out of practice leads back to the problem it left, or to the list once that one is finished or replaced', () => {
  const problems = [{ id: 'aa', done: true }, { id: 'bb', done: false }, { id: 'cc', done: false }]
  const back = (problemId: string | null) => {
    const query = new URL(withOnward('/courses/c/topics/t?view=read&focus=k#chunk-1', 't', { view: 'practice', problemId }), 'http://x').searchParams
    const link = onwardLink('/courses/c/topics/t', query.get('then') ?? undefined, query.get('problem') ?? undefined)
    return practiceStart(new URL(link!.href, 'http://x').searchParams.get('problem') ?? undefined, problems)
  }
  assert.deepEqual(back('cc'), { index: 2 })
  // Finished meanwhile, gone since practice was rewritten, a position from an old link, or none chosen: never the first open one.
  for (const problemId of ['aa', 'gone', '1-x9', null]) assert.equal(back(problemId), 'choose')
  // An address that asks for nothing opens practice as usual.
  assert.equal(practiceStart(undefined, problems), null)
})
