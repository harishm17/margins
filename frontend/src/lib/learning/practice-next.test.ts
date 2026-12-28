import assert from 'node:assert/strict'
import test from 'node:test'
import { nextPracticeProblem } from './practice-next'

type Problem = { difficulty: 'easy' | 'medium' | 'hard' | null; finished: boolean; conceptIds: string[] }
const set = (...levels: Problem['difficulty'][]): Problem[] => levels.map((difficulty) => ({ difficulty, finished: false, conceptIds: [] }))
const clean = { anyRung3: false, idk: false, surrendered: false, allFirstTry: false, struggledConceptIds: [] }
const finishing = (problems: Problem[], ...indexes: number[]) => problems.map((p, i) => (indexes.includes(i) ? { ...p, finished: true } : p))

test('easier problem after rung 3', () => {
  // Problem 1 (medium) needed the Connect hint: the first unfinished easier one comes next, though a medium one is closer.
  const problems = finishing(set('easy', 'medium', 'medium', 'easy'), 1)
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, anyRung3: true }), { index: 0, offerExample: false, sameIdea: false })
  // The same after an I don't know and after a surrender.
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, idk: true }), { index: 0, offerExample: false, sameIdea: false })
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, surrendered: true }), { index: 0, offerExample: false, sameIdea: false })
})

test('harder after all first try', () => {
  const problems = finishing(set('medium', 'medium', 'hard', 'easy'), 0)
  assert.deepEqual(nextPracticeProblem(problems, { index: 0, ...clean, allFirstTry: true }), { index: 2, offerExample: false, sameIdea: false })
  // Nothing harder is left: the next one in order.
  const top = finishing(set('hard', 'medium', 'easy'), 0)
  assert.deepEqual(nextPracticeProblem(top, { index: 0, ...clean, allFirstTry: true }), { index: 1, offerExample: false, sameIdea: false })
})

test('help outranks a clean sweep, and a problem with no stated difficulty counts as medium', () => {
  const problems = finishing(set('easy', null, 'hard'), 1)
  // All first try but a surrender somewhere is not a clean sweep.
  assert.deepEqual(nextPracticeProblem(problems, { index: 1, ...clean, allFirstTry: true, surrendered: true }), { index: 0, offerExample: false, sameIdea: false })
  // A medium problem finished clean: the null one counts as medium, so the hard one is harder.
  assert.deepEqual(nextPracticeProblem(finishing(set('medium', 'hard', null), 0), { index: 0, ...clean, allFirstTry: true }), { index: 1, offerExample: false, sameIdea: false })
})

test('after a struggle the next problem re-tests the idea that went badly', () => {
  // Problem 1 (medium, idea a) went badly. Problem 0 is easier but on idea b; problem 3 is easier and on idea a.
  const ideas = ['b', 'a', 'b', 'a', 'a']
  const problems = finishing(set('easy', 'medium', 'medium', 'easy', 'medium'), 1).map((p, i) => ({ ...p, conceptIds: [ideas[i]] }))
  const struggled = { index: 1, ...clean, surrendered: true, struggledConceptIds: ['a'] }
  assert.deepEqual(nextPracticeProblem(problems, struggled), { index: 3, offerExample: false, sameIdea: true })
  // No easier problem on idea a: the same idea at the same level beats an easier problem on another idea, with a worked example offered.
  const noEasyA = finishing(problems, 1, 3)
  assert.deepEqual(nextPracticeProblem(noEasyA, struggled), { index: 4, offerExample: true, sameIdea: true })
  // Nothing open on idea a at this level or below: the easier problem as before.
  assert.deepEqual(nextPracticeProblem(finishing(problems, 1, 3, 4), struggled), { index: 0, offerExample: false, sameIdea: false })
  // A harder problem on the same idea is not a re-test after a struggle.
  const hardA = finishing(set('hard', 'medium', 'medium'), 1).map((p, i) => ({ ...p, conceptIds: [['a', 'a', 'b'][i]] }))
  assert.deepEqual(nextPracticeProblem(hardA, struggled), { index: 2, offerExample: true, sameIdea: false })
})
