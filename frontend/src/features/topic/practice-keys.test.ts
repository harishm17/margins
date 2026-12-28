import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  groupProgress,
  heldWithOldMarks,
  losesWork,
  mergeServerProgress,
  parseProgress,
  parseStepDraft,
  parseStepKey,
  practiceStepKey,
  problemOfRow,
  problemScore,
  progressFromProblems,
  EMPTY,
  type PracticeProgress,
  type ProblemProgress,
} from './practice-keys'

const key = practiceStepKey

test('a step key is read back; anything else is no key', () => {
  assert.deepEqual(parseStepKey(key('9f2c', 1)), { problemId: '9f2c', stepIndex: 1 })
  for (const other of ['nonsense', '|1', '9f2c|y', '1|title|1']) assert.equal(parseStepKey(other), null)
})

const problems = [{ id: '0', title: 'A' }, { id: '1', title: 'B' }, { id: '2', title: 'C' }]
const none = { attempted: [], firstTry: [], rungs: {}, missRungs: {}, trippedUp: {}, idk: [] }

test('stored progress parses with and without hints, and survives garbage', () => {
  assert.deepEqual(parseProgress(JSON.stringify({ solved: ['a'], revealed: ['b'] })), {
    solved: ['a'],
    revealed: ['b'],
    hinted: [],
    ...none,
    attempted: ['a', 'b'],
  })
  assert.deepEqual(parseProgress('{oops'), { solved: [], revealed: [], hinted: [], ...none })
  assert.deepEqual(parseProgress(null), { solved: [], revealed: [], hinted: [], ...none })
})

test('server rows turn back into the keys the views use', () => {
  const rows: ProblemProgress[] = [
    {
      problemId: '1',
      solvedSteps: [0, 2],
      revealedSteps: [1],
      hintedSteps: [2],
      attemptedSteps: [0, 1, 2],
      firstTrySteps: [0],
      maxRungs: { '2': 1 },
      missRungs: { '1': 0 },
      dontKnowSteps: [1],
    },
  ]
  assert.deepEqual(progressFromProblems(rows), {
    solved: [key('1', 0), key('1', 2)],
    revealed: [key('1', 1)],
    hinted: [key('1', 2)],
    attempted: [key('1', 0), key('1', 1), key('1', 2)],
    firstTry: [key('1', 0)],
    rungs: { [key('1', 2)]: 1 },
    missRungs: { [key('1', 1)]: 0 },
    trippedUp: {},
    idk: [key('1', 1)],
  })
  assert.deepEqual(groupProgress(progressFromProblems(rows)), rows)
})

test('the server wins for problems it has a row for; local-only problems are kept and uploaded', () => {
  const local = {
    ...none,
    solved: [key('0', 0), key('0', 1), key('2', 0)],
    revealed: [],
    hinted: [],
  }
  const server: ProblemProgress[] = [{ problemId: '0', version: 1, solvedSteps: [0], revealedSteps: [], hintedSteps: [] }]
  const { merged, toUpload } = mergeServerProgress(local, server, problems, problems)
  assert.deepEqual(merged.solved.sort(), [key('0', 0), key('2', 0)].sort())
  assert.deepEqual(toUpload.map((group) => group.problemId), ['2'])
  // The page was left before the last step's save was stored: the server's row is the older one (2026-12-28).
  const left = mergeServerProgress(local, server, problems, problems, { '0': { version: 1, run: '', unsaved: true } })
  assert.deepEqual([left.merged.solved.sort(), left.toUpload.map((group) => group.problemId), left.toResend], [local.solved, ['2'], ['0']])
  // Or it is later by the browser's own save whose answer was lost: the change stands on the version it was made on, and the server decides.
  const own = mergeServerProgress(local, [{ ...server[0], version: 3 }], problems, problems, { '0': { version: 1, run: '', unsaved: true } })
  assert.deepEqual([own.merged.solved.sort(), own.toResend, own.held['0']], [local.solved, ['0'], { version: 1, run: '', unsaved: true }])
  // A change marked before rows had versions counts as made on the row as it is (the deploy of 2026-12-28 would have dropped it).
  const marked = mergeServerProgress(local, [{ ...server[0], version: 4, run: 'r' }], problems, problems, heldWithOldMarks({}, ['0'], [{ ...server[0], version: 4, run: 'r' }]))
  assert.deepEqual([marked.merged.solved.sort(), marked.toResend, marked.held['0']], [local.solved, ['0'], { version: 4, run: 'r', unsaved: true }])
  // Unless the problem it was about has been replaced.
  assert.deepEqual(mergeServerProgress(local, server, problems, [], { '0': { version: 1, run: '', unsaved: true } }).toResend, [])
  // A page the router kept from before a save that was answered: its row is older than one seen, or it has none yet.
  for (const kept of [server, []]) {
    const back = mergeServerProgress(local, kept, problems, problems, { '0': { version: 2, run: '', unsaved: false } })
    assert.deepEqual([back.merged.solved.sort(), back.toUpload.map((group) => group.problemId), back.toResend, back.held['0']], [local.solved, ['2'], [], { version: 2, run: '', unsaved: false }])
  }
})

test('a problem started over on another device stays started over', () => {
  const local = { ...none, solved: [key('0', 0), key('0', 1)], revealed: [], hinted: [] }
  const server: ProblemProgress[] = [{ problemId: '0', solvedSteps: [], revealedSteps: [], hintedSteps: [] }]
  const { merged, toUpload } = mergeServerProgress(local, server, problems, problems)
  assert.deepEqual(merged, { solved: [], revealed: [], hinted: [], ...none })
  assert.deepEqual(toUpload, [])
  // Also when this browser has a change the server never answered: it was made in the run before.
  const stale = mergeServerProgress(local, [{ ...server[0], version: 3, run: 'theirs' }], problems, problems, { '0': { version: 2, run: '', unsaved: true } })
  assert.deepEqual([stale.merged.solved, stale.toUpload, stale.toResend, stale.held], [[], [], [], { '0': { version: 3, run: 'theirs', unsaved: false } }])
  // That drop is worth a notice; without an unanswered change there is nothing to tell.
  const answered = mergeServerProgress(local, [{ ...server[0], version: 3, run: 'theirs' }], problems, problems, { '0': { version: 2, run: '', unsaved: false } })
  assert.deepEqual([stale.lost, answered.lost], [['0'], []])
  // Nor when the unsent "Start over" was of a problem that has been replaced since.
  const replaced = mergeServerProgress(EMPTY, [{ ...server[0], solvedSteps: [0], version: 3, run: 'theirs' }], problems, [], { '0': { version: 2, run: 'mine', unsaved: true, startedOver: true } })
  assert.deepEqual(replaced.lost, [])
})

test('taking the server\'s row costs the student something only when the row lacks it', () => {
  const row = { problemId: '0', version: 3, run: 'r', solvedSteps: [0, 1], revealedSteps: [], hintedSteps: [0], attemptedSteps: [0, 1], maxRungs: { '0': 3 }, trippedUp: 'the sign' }
  const cases: [string, Partial<PracticeProgress>, boolean][] = [
    ['less than the row', { solved: [key('0', 0)], attempted: [key('0', 0), key('0', 1)], revealed: [key('0', 1)], rungs: { [key('0', 0)]: 1 } }, false],
    ['the same answer', { trippedUp: { '0': 'the sign' } }, false],
    ['a solved step', { solved: [key('0', 2)] }, true],
    ['a shown answer', { revealed: [key('0', 2)] }, true],
    ['a checked step', { attempted: [key('0', 2)] }, true],
    ['a further hint', { rungs: { [key('0', 0)]: 4 } }, true],
    ['another answer', { trippedUp: { '0': 'the unit' } }, true],
    ['work on another problem', { solved: [key('2', 0)] }, false],
  ]
  for (const [name, mine, loses] of cases) assert.equal(losesWork({ ...EMPTY, ...mine }, '0', row), loses, name)
  // A "Start over" made here and undone by the row, unless the row is of that run.
  const held = (run: string) => ({ version: 2, run, unsaved: true, startedOver: true })
  assert.deepEqual([losesWork(EMPTY, '0', row, held('mine')), losesWork(EMPTY, '0', row, held('r'))], [true, false])
})

test('progress kept before problems had ids is carried to them, and what is about a replaced problem goes', () => {
  // By position and title, as the browser kept it. A title may have bars in it.
  const old = { ...none, solved: ['0|A | B|1', '1|Gone|0'], revealed: [], hinted: [], rungs: { '0|A | B|1': 2 }, trippedUp: { '0|A | B': 'the sign' } }
  const kept = mergeServerProgress(old, [], [{ id: '0', title: 'A | B' }, { id: '1', title: 'New' }], [])
  assert.deepEqual([kept.merged.solved, kept.merged.rungs, kept.merged.trippedUp], [[key('0', 1)], { [key('0', 1)]: 2 }, { '0': 'the sign' }])
  // Practice written since has generated ids: the same position and title is another problem.
  const replaced = mergeServerProgress(old, [], [{ id: '9f2c', title: 'A | B' }], [])
  assert.deepEqual([replaced.merged.solved, replaced.toUpload], [[], []])
})

test('a problem that goes by its position never takes over the work on the one it replaced', () => {
  const now = [{ id: '0', title: 'New' }, { id: '9f2c', title: 'Renamed' }]
  const row = (problemId: string, problemTitle: string) => ({ problemId, problemIndex: 0, problemTitle })
  assert.equal(problemOfRow(row('0', 'Old'), now), undefined)
  assert.equal(problemOfRow(row('0', 'New'), now), now[0])
  assert.equal(problemOfRow(row('9f2c', 'Before'), now), now[1])
  // Nor the answer typed to it, which a draft from before drafts named their problem cannot tell either.
  const typed = { answer: '4', working: 'w' }
  const draft = (id: string, title?: string) => parseStepDraft({ ...typed, title }, id, 'New')
  assert.deepEqual([draft('0', 'Old'), draft('0'), draft('0', 'New'), draft('9f2c')], [null, null, { ...typed, title: 'New' }, { ...typed, title: 'New' }])
  const local = { ...none, solved: [key('0', 0), key('9f2c', 0)], revealed: [], hinted: [], trippedUp: { '0': 'the sign' } }
  const solved = (seen: typeof now) => mergeServerProgress(local, [], now, seen).toUpload.map((group) => group.problemId)
  assert.deepEqual(solved([{ id: '0', title: 'Old' }]), ['9f2c'])
  assert.deepEqual(solved([{ id: '0', title: 'New' }]), ['0', '9f2c'])
})

test('an I don\'t know is never uploaded, and alone it is no problem to save', () => {
  const local = { ...none, revealed: [], hinted: [], solved: [key('0', 0)], attempted: [key('0', 0)], idk: [key('0', 0), key('1', 0)] }
  const { merged, toUpload } = mergeServerProgress(local, [], problems, problems)
  assert.deepEqual(toUpload.map((group) => [group.problemId, 'dontKnowSteps' in group]), [['0', false]])
  assert.deepEqual(merged.idk, [key('0', 0)])
})

test('the score is the steps solved without a hint over all steps', () => {
  assert.equal(problemScore({ solvedSteps: [0, 1, 2], hintedSteps: [] }, 3), 1)
  assert.equal(problemScore({ solvedSteps: [0, 1, 2], hintedSteps: [1] }, 3), 2 / 3)
  assert.equal(problemScore({ solvedSteps: [0], hintedSteps: [0] }, 4), 0)
  assert.equal(problemScore({ solvedSteps: [0, 1], hintedSteps: [] }, 4), 0.5)
  assert.equal(problemScore({ solvedSteps: [], hintedSteps: [] }, 0), 0)
})
