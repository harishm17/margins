import assert from 'node:assert/strict'
import test from 'node:test'
import { nextPracticeProblem } from './practice-next'

type Problem = { difficulty: 'easy' | 'medium' | 'hard' | null; finished: boolean; conceptIds: string[]; struggledConceptIds: string[] }
const set = (...levels: Problem['difficulty'][]): Problem[] => levels.map((difficulty) => ({ difficulty, finished: false, conceptIds: [], struggledConceptIds: [] }))
const clean = { anyRung3: false, idk: false, surrendered: false, allFirstTry: false, struggledConceptIds: [] }
const finishing = (problems: Problem[], ...indexes: number[]) => problems.map((p, i) => (indexes.includes(i) ? { ...p, finished: true } : p))

test('easier problem after rung 3', () => {
  // Problem 1 (medium) needed the Connect hint: the first unfinished easier one comes next, though a medium one is closer.
  const problems = finishing(set('easy', 'medium', 'medium', 'easy'), 1)
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, anyRung3: true }), { index: 0, supportFirst: false, sameIdea: false, focusConceptId: null })
  // The same after an I don't know and after a surrender.
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, idk: true }), { index: 0, supportFirst: false, sameIdea: false, focusConceptId: null })
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, surrendered: true }), { index: 0, supportFirst: false, sameIdea: false, focusConceptId: null })
})

test('harder after all first try', () => {
  const problems = finishing(set('medium', 'medium', 'hard', 'easy'), 0)
  assert.deepEqual(nextPracticeProblem(problems, { index: 0, ...clean, allFirstTry: true }), { index: 2, supportFirst: false, sameIdea: false, focusConceptId: null })
  // Nothing harder is left: the next one in order.
  const top = finishing(set('hard', 'medium', 'easy'), 0)
  assert.deepEqual(nextPracticeProblem(top, { index: 0, ...clean, allFirstTry: true }), { index: 1, supportFirst: false, sameIdea: false, focusConceptId: null })
})

test('help outranks a clean sweep, and a problem with no stated difficulty counts as medium', () => {
  const problems = finishing(set('easy', null, 'hard'), 1)
  // All first try but a surrender somewhere is not a clean sweep.
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, allFirstTry: true, surrendered: true }), { index: 0, supportFirst: false, sameIdea: false, focusConceptId: null })
  // A medium problem finished clean: the null one counts as medium, so the hard one is harder.
  assert.deepEqual(nextPracticeProblem(finishing(set('medium', 'hard', null), 0), { index: 0, ...clean, allFirstTry: true }), { index: 1, supportFirst: false, sameIdea: false, focusConceptId: null })
})

test('after a struggle the next problem tries the idea that went badly again', () => {
  // Problem 1 (medium, idea a) went badly. Problem 0 is easier but on idea b; problem 3 is easier and on idea a.
  const tagged = (levels: Problem['difficulty'][], ideas: string[]) => set(...levels).map((p, i) => ({ ...p, conceptIds: [ideas[i]] }))
  const problems = finishing(tagged(['easy', 'medium', 'medium', 'easy', 'medium'], ['b', 'a', 'b', 'a', 'a']), 1)
  const struggled = { index: 1, ...clean, surrendered: true, struggledConceptIds: ['a'] }
  assert.deepEqual(nextPracticeProblem(problems, struggled), { index: 3, supportFirst: false, sameIdea: true, focusConceptId: 'a' })
  // No easier problem on idea a: the same idea at the same level beats an easier problem on another idea, with a worked example offered.
  assert.deepEqual(nextPracticeProblem(finishing(problems, 3), struggled), { index: 4, supportFirst: true, sameIdea: true, focusConceptId: 'a' })
  // Nothing open on idea a at this level or below: the easier problem as before, the example still about idea a.
  assert.deepEqual(nextPracticeProblem(finishing(problems, 3, 4), struggled), { index: 0, supportFirst: false, sameIdea: false, focusConceptId: 'a' })
  // Problem 1 is the last on idea a: the search wraps to the easier one before it.
  const wrapped = finishing(tagged(['easy', 'medium', 'medium'], ['a', 'a', 'b']), 1)
  assert.deepEqual(nextPracticeProblem(wrapped, struggled), { index: 0, supportFirst: false, sameIdea: true, focusConceptId: 'a' })
  // A harder problem on the same idea is not a retest after a struggle.
  const hardA = finishing(tagged(['hard', 'medium', 'medium'], ['a', 'a', 'b']), 1)
  assert.deepEqual(nextPracticeProblem(hardA, struggled), { index: 2, supportFirst: true, sameIdea: false, focusConceptId: 'a' })
  // Nor is a harder one chosen because it comes first; with only harder ones open, support is recommended and no problem.
  const hardAhead = finishing(tagged(['medium', 'medium', 'hard'], ['b', 'a', 'a']), 1)
  assert.deepEqual(nextPracticeProblem(hardAhead, struggled), { index: 0, supportFirst: true, sameIdea: false, focusConceptId: 'a' })
  assert.deepEqual(nextPracticeProblem(finishing(hardAhead, 0), struggled), { index: null, supportFirst: true, sameIdea: false, focusConceptId: 'a' })
})

test('the same-level retest looks forward, follows the concept it shares, and is given once', () => {
  const levels = (n: number) => set(...Array.from({ length: n }, () => 'medium' as const))
  // Problems 0 and 3 are both on idea a; after problem 1 the search goes forward to 3, not back to the skipped 0.
  const ahead = finishing(levels(4).map((p, i) => ({ ...p, conceptIds: [['a', 'a', 'c', 'a'][i]] })), 1)
  const onA = { index: 1, ...clean, idk: true, struggledConceptIds: ['a'] }
  assert.deepEqual(nextPracticeProblem(ahead, onA), { index: 3, supportFirst: true, sameIdea: true, focusConceptId: 'a' })
  // Two ideas went badly and only one on b is open: the example opens on b, the idea the next problem shares.
  const onAB = { ...onA, struggledConceptIds: ['a', 'b'] }
  const onlyB = finishing(levels(3).map((p, i) => ({ ...p, conceptIds: [['a', 'a', 'b'][i]] })), 1)
  assert.deepEqual(nextPracticeProblem(onlyB, onAB), { index: 2, supportFirst: true, sameIdea: true, focusConceptId: 'b' })
  // Idea a also went badly on finished problem 0: its same-level retest was had, so an easier problem on another idea comes next.
  const again = finishing(set('medium', 'medium', 'medium', 'easy').map((p, i) => ({ ...p, conceptIds: [['a', 'a', 'a', 'c'][i]] })), 0, 1).map((p, i) =>
    i === 0 ? { ...p, struggledConceptIds: ['a'] } : p
  )
  assert.deepEqual(nextPracticeProblem(again, onA), { index: 3, supportFirst: false, sameIdea: false, focusConceptId: 'a' })
  // With no easier one open, a same-level problem on another idea comes before the third on idea a, and support before both.
  const sameLevel = again.map((p, i) => (i === 3 ? { ...p, difficulty: 'medium' as const } : p))
  assert.deepEqual(nextPracticeProblem(sameLevel, onA), { index: 3, supportFirst: true, sameIdea: false, focusConceptId: 'a' })
  assert.deepEqual(nextPracticeProblem(finishing(sameLevel, 3), onA), { index: null, supportFirst: true, sameIdea: false, focusConceptId: 'a' })
  // The limit is per idea: a problem on both a and b is still a retest of b, which has not had one.
  const mixed = finishing(sameLevel, 3).map((p, i) => (i === 2 ? { ...p, conceptIds: ['a', 'b'] } : p))
  assert.deepEqual(nextPracticeProblem(mixed, onAB), { index: 2, supportFirst: true, sameIdea: true, focusConceptId: 'b' })
  // Idea a going badly on a problem of another level does not use up the retest at this one.
  const otherLevel = again.map((p, i) => (i === 0 ? { ...p, difficulty: 'hard' as const } : p))
  assert.deepEqual(nextPracticeProblem(otherLevel, onA), { index: 2, supportFirst: true, sameIdea: true, focusConceptId: 'a' })
})
