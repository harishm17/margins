import type { PracticeProblem } from './types'

/** Practice step keys and progress parsing: plain functions, usable on the server and in the browser. */

/**
 * Step keys the student solved, was shown the answer to, or took a hint on; the steps with a checked
 * answer and the ones right on the first check; the highest help rung used per step; the rung each
 * step had reached at its first wrong check (a step is in it only if a miss was recorded); and the
 * answers to "What tripped you up?" by problem id.
 */
export type PracticeProgress = {
  solved: string[]
  revealed: string[]
  hinted: string[]
  attempted: string[]
  firstTry: string[]
  rungs: Record<string, number>
  missRungs: Record<string, number>
  trippedUp: Record<string, string>
  /** Steps where "I don't know" was pressed, to choose the next problem. The server reads them from its own record (the tutor state). */
  idk: string[]
}

/** The rung of a hint opened before rungs existed: the old single hint is the connect hint. */
const LEGACY_HINT_RUNG = 3

export const EMPTY: PracticeProgress = { solved: [], revealed: [], hinted: [], attempted: [], firstTry: [], rungs: {}, missRungs: {}, trippedUp: {}, idk: [] }
export const practiceStepKey = (problemId: string, stepIndex: number): string => `${problemId}|${stepIndex}`

/** Every step key of the current practice content, in order. */
export function practiceKeys(problems: PracticeProblem[] | undefined): string[] {
  return (problems ?? []).flatMap((problem) => problem.steps.map((_step, stepIndex) => practiceStepKey(problem.id, stepIndex)))
}

/** A problem stored without an id goes by its position, which the problem that replaces it may have too: only the title tells them apart. */
export const isPositionId = (problemId: string): boolean => /^\d+$/.test(problemId)

/** The problem of the current practice that a request, or a state stored with an id, names. A position names it only together with its title. */
export const namedProblem = <T extends { id: string; title: string }>(problems: readonly T[], name: { problemId: string; problemTitle?: string }): T | undefined =>
  problems.find((problem) => problem.id === name.problemId && (!isPositionId(problem.id) || problem.title === name.problemTitle))

/** How a request names a problem, so that `namedProblem` finds it. */
export const problemName = ({ id, title }: ProblemRef): { problemId: string; problemTitle?: string } => ({ problemId: id, ...(isPositionId(id) ? { problemTitle: title } : {}) })

export type StepDraft = { answer: string; working: string; title: string }

/** A stored draft of this problem's step. Under a position it is this problem's only when it says so. */
export function parseStepDraft(raw: unknown, problemId: string, title: string): StepDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const { answer, working, title: stored } = raw as Record<string, unknown>
  if (isPositionId(problemId) && stored !== title) return null
  return typeof answer === 'string' && typeof working === 'string' ? { answer, working, title } : null
}

/**
 * The problem of the current practice a stored progress row is about, or undefined when it has been replaced. A row from
 * before problems had ids names a position and a title: it is about the problem there only if that one is as old.
 */
export function problemOfRow<T extends { id: string; title: string }>(
  row: { problemId: string | null; problemIndex: number; problemTitle: string },
  problems: readonly T[]
): T | undefined {
  if (row.problemId !== null) return namedProblem(problems, { problemId: row.problemId, problemTitle: row.problemTitle })
  const there = problems[row.problemIndex]
  return there?.id === String(row.problemIndex) && there.title === row.problemTitle ? there : undefined
}

/** What a page that shows no practice still needs to know of its problems. */
export type ProblemRef = Pick<PracticeProblem, 'id' | 'title'>

/** A key the browser kept before problems had ids ("2|Title|1", or "2|Title" for a problem) under the problem's id; null when that problem is gone. */
function renamed(key: string, problems: readonly ProblemRef[], ofStep: boolean): string | null {
  const [, index, title, step] = key.match(ofStep ? /^(\d+)\|([^]*)\|(\d+)$/ : /^(\d+)\|([^]*)$/) ?? []
  if (index === undefined) return key
  const problem = problemOfRow({ problemId: null, problemIndex: Number(index), problemTitle: title }, problems)
  if (!problem) return null
  return ofStep ? practiceStepKey(problem.id, Number(step)) : problem.id
}

/** Browser progress from before problems had ids, brought to today's keys. What is about a replaced problem goes. */
function renameOldKeys(progress: PracticeProgress, problems: readonly ProblemRef[]): PracticeProgress {
  const list = (keys: string[]) => keys.flatMap((key) => renamed(key, problems, true) ?? [])
  const map = <T,>(entries: Record<string, T>, ofStep = true): Record<string, T> =>
    Object.fromEntries(
      Object.entries(entries).flatMap(([key, value]) => {
        const name = renamed(key, problems, ofStep)
        return name === null ? [] : [[name, value]]
      })
    )
  return {
    solved: list(progress.solved),
    revealed: list(progress.revealed),
    hinted: list(progress.hinted),
    attempted: list(progress.attempted),
    firstTry: list(progress.firstTry),
    rungs: map(progress.rungs),
    missRungs: map(progress.missRungs),
    trippedUp: map(progress.trippedUp, false),
    idk: list(progress.idk),
  }
}

const isRung = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 5

export function parseProgress(raw: string | null | undefined): PracticeProgress {
  if (!raw) return EMPTY
  try {
    const value = JSON.parse(raw) as Partial<PracticeProgress>
    const strings = (list: unknown) => (Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [])
    const isMap = (map: unknown): map is Record<string, unknown> => !!map && typeof map === 'object' && !Array.isArray(map)
    const solved = strings(value.solved)
    const revealed = strings(value.revealed)
    const hinted = strings(value.hinted)
    // Progress stored before rungs: every finished step was checked or had its hint opened, and a hint was the connect hint.
    const stored = Array.isArray(value.attempted)
    const rungs: Record<string, number> = {}
    if (isMap(value.rungs)) for (const [key, rung] of Object.entries(value.rungs)) if (isRung(rung)) rungs[key] = rung
    if (!stored) for (const key of hinted) rungs[key] = LEGACY_HINT_RUNG
    const missRungs: Record<string, number> = {}
    if (isMap(value.missRungs)) for (const [key, rung] of Object.entries(value.missRungs)) if (isRung(rung)) missRungs[key] = rung
    const trippedUp: Record<string, string> = {}
    if (isMap(value.trippedUp)) for (const [key, answer] of Object.entries(value.trippedUp)) if (typeof answer === 'string') trippedUp[key] = answer
    return {
      solved,
      revealed,
      hinted,
      attempted: stored ? strings(value.attempted) : [...new Set([...solved, ...revealed])],
      firstTry: strings(value.firstTry),
      rungs,
      missRungs,
      trippedUp,
      idk: strings(value.idk),
    }
  } catch {
    return EMPTY
  }
}

export function solvedCount(progress: PracticeProgress, keys: string[]): number {
  const solved = new Set(progress.solved)
  return keys.filter((key) => solved.has(key)).length
}

/** At least this share of the steps solved counts the practice as done. */
export const PRACTICE_DONE_SHARE = 0.8

// ---------------------------------------------------------------------------------------
// Step keys and the server's per-problem rows

/** A key taken apart, or null when it is not a key. */
export function parseStepKey(key: string): { problemId: string; stepIndex: number } | null {
  const [, problemId, step] = key.match(/^([^|]+)\|(\d+)$/) ?? []
  return problemId === undefined ? null : { problemId, stepIndex: Number(step) }
}

/**
 * One problem's progress as the server stores it: step positions (0-based) by state. The fields
 * after `hintedSteps` are absent on rows and uploads from before rungs: the server then records
 * no practice evidence for the problem.
 */
export type ProblemProgress = {
  problemId: string
  solvedSteps: number[]
  revealedSteps: number[]
  hintedSteps: number[]
  /** Steps with a checked answer; steps right on the first check; the highest rung per step (step -> rung). */
  attemptedSteps?: number[]
  firstTrySteps?: number[]
  maxRungs?: Record<string, number>
  /** Step -> the rung reached at its first wrong check; a step is here only if a miss was stored. */
  missRungs?: Record<string, number>
  /** The student's answer to "What tripped you up?". */
  trippedUp?: string
  /** Steps where "I don't know" was pressed, from the server's tutor state. The browser never sends it (`uploadOf`). */
  dontKnowSteps?: number[]
  /** The version of the server's row: it goes up with every save. */
  version?: number
  /** The run through the problem the row is in: "Start over" begins another. */
  run?: string
}

/**
 * What the browser knows of the server's row of a problem: the newest version it has seen, which its own state is made on
 * (0: no row yet), the run its state is in ('': never started over), and whether it holds a change the server has not answered.
 * `startedOver`: a "Start over" made here is part of that change.
 */
export type HeldRow = { version: number; run: string; unsaved: boolean; startedOver?: boolean }

const sortedUnique = (values: number[]) => [...new Set(values)].sort((a, b) => a - b)

/** Local progress grouped by problem. */
export function groupProgress(progress: PracticeProgress): ProblemProgress[] {
  type Group = ProblemProgress & {
    attemptedSteps: number[]
    firstTrySteps: number[]
    maxRungs: Record<string, number>
    missRungs: Record<string, number>
    dontKnowSteps: number[]
  }
  const groups = new Map<string, Group>()
  const groupOf = ({ problemId }: { problemId: string }): Group => {
    const group = groups.get(problemId) ?? {
      problemId,
      solvedSteps: [],
      revealedSteps: [],
      hintedSteps: [],
      attemptedSteps: [],
      firstTrySteps: [],
      maxRungs: {},
      missRungs: {},
      dontKnowSteps: [],
    }
    groups.set(problemId, group)
    return group
  }
  const add = (keys: string[], field: 'solvedSteps' | 'revealedSteps' | 'hintedSteps' | 'attemptedSteps' | 'firstTrySteps') => {
    for (const key of keys) {
      const parsed = parseStepKey(key)
      if (parsed) groupOf(parsed)[field].push(parsed.stepIndex)
    }
  }
  add(progress.solved, 'solvedSteps')
  add(progress.revealed, 'revealedSteps')
  add(progress.hinted, 'hintedSteps')
  add(progress.attempted, 'attemptedSteps')
  add(progress.firstTry, 'firstTrySteps')
  for (const [key, rung] of Object.entries(progress.rungs)) {
    const parsed = parseStepKey(key)
    if (parsed) groupOf(parsed).maxRungs[String(parsed.stepIndex)] = rung
  }
  for (const [key, rung] of Object.entries(progress.missRungs)) {
    const parsed = parseStepKey(key)
    if (parsed) groupOf(parsed).missRungs[String(parsed.stepIndex)] = rung
  }
  for (const [problemId, answer] of Object.entries(progress.trippedUp)) {
    if (!problemId.includes('|') && answer.trim()) groupOf({ problemId }).trippedUp = answer
  }
  // An I don't know is an attempt on its step, so it only adds to a problem that has progress: alone it is no problem to save.
  for (const key of progress.idk) {
    const parsed = parseStepKey(key)
    if (parsed) groups.get(parsed.problemId)?.dontKnowSteps.push(parsed.stepIndex)
  }
  return [...groups.values()].map((group) => ({
    ...group,
    solvedSteps: sortedUnique(group.solvedSteps),
    revealedSteps: sortedUnique(group.revealedSteps).filter((step) => !group.solvedSteps.includes(step)),
    hintedSteps: sortedUnique(group.hintedSteps),
    attemptedSteps: sortedUnique(group.attemptedSteps),
    firstTrySteps: sortedUnique(group.firstTrySteps),
    dontKnowSteps: sortedUnique(group.dontKnowSteps),
  }))
}

/** A problem's progress as it is sent and compared: without the I don't knows, which are the server's own record. (A group of local progress has no version.) */
export function uploadOf(problem: ProblemProgress): ProblemProgress {
  const { dontKnowSteps: _, ...rest } = problem
  return rest
}

/** Server rows back into local keys. */
export function progressFromProblems(problems: ProblemProgress[]): PracticeProgress {
  const key = (problem: ProblemProgress, step: number) => practiceStepKey(problem.problemId, step)
  const rungs: Record<string, number> = {}
  const missRungs: Record<string, number> = {}
  const trippedUp: Record<string, string> = {}
  for (const problem of problems) {
    for (const [step, rung] of Object.entries(problem.missRungs ?? {})) missRungs[key(problem, Number(step))] = rung
    for (const [step, rung] of Object.entries(problem.maxRungs ?? {})) rungs[key(problem, Number(step))] = rung
    // A hint opened before rungs were stored was the connect hint.
    for (const step of problem.hintedSteps) rungs[key(problem, step)] ??= LEGACY_HINT_RUNG
    if (problem.trippedUp) trippedUp[problem.problemId] = problem.trippedUp
  }
  return {
    solved: problems.flatMap((problem) => problem.solvedSteps.map((step) => key(problem, step))),
    revealed: problems.flatMap((problem) => problem.revealedSteps.map((step) => key(problem, step))),
    hinted: problems.flatMap((problem) => problem.hintedSteps.map((step) => key(problem, step))),
    // Rows from before rungs store no attempts: a finished step was checked or had its hint opened.
    attempted: problems.flatMap((problem) =>
      sortedUnique([...(problem.attemptedSteps ?? []), ...problem.solvedSteps, ...problem.revealedSteps]).map((step) => key(problem, step))
    ),
    firstTry: problems.flatMap((problem) => (problem.firstTrySteps ?? []).map((step) => key(problem, step))),
    rungs,
    missRungs,
    trippedUp,
    idk: problems.flatMap((problem) => (problem.dontKnowSteps ?? []).map((step) => key(problem, step))),
  }
}

/** Progress with everything of one problem taken out (to put the server's state of it in its place). */
export function withoutProblem(progress: PracticeProgress, problemId: string): PracticeProgress {
  const other = (key: string) => parseStepKey(key)?.problemId !== problemId
  const keep = <T,>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).filter(([key]) => other(key)))
  return {
    solved: progress.solved.filter(other),
    revealed: progress.revealed.filter(other),
    hinted: progress.hinted.filter(other),
    attempted: progress.attempted.filter(other),
    firstTry: progress.firstTry.filter(other),
    rungs: keep(progress.rungs),
    missRungs: keep(progress.missRungs),
    trippedUp: Object.fromEntries(Object.entries(progress.trippedUp).filter(([id]) => id !== problemId)),
    idk: progress.idk.filter(other),
  }
}

/**
 * The progress with one problem replaced by the server's row of it (or emptied when the server has
 * none): the server's state wins for that problem and nothing of the browser's is kept. Used when the
 * server refuses a save.
 */
export function replaceProblem(
  progress: PracticeProgress,
  problemId: string,
  server: ProblemProgress | null
): PracticeProgress {
  const rest = withoutProblem(progress, problemId)
  if (!server) return rest
  const theirs = progressFromProblems([server])
  return {
    solved: [...rest.solved, ...theirs.solved],
    revealed: [...rest.revealed, ...theirs.revealed],
    hinted: [...rest.hinted, ...theirs.hinted],
    attempted: [...rest.attempted, ...theirs.attempted],
    firstTry: [...rest.firstTry, ...theirs.firstTry],
    rungs: { ...rest.rungs, ...theirs.rungs },
    missRungs: { ...rest.missRungs, ...theirs.missRungs },
    trippedUp: { ...rest.trippedUp, ...theirs.trippedUp },
    idk: [...rest.idk, ...theirs.idk],
  }
}

/** The version and run of the server's row of a problem. */
const rowAt = (server: readonly ProblemProgress[], id: string) => {
  const row = server.find((item) => item.problemId === id)
  return { version: row?.version ?? 0, run: row?.run ?? '' }
}

/**
 * Whether taking the server's row of a problem costs the student something: work on a step or an answer to "What tripped you
 * up?" that the row lacks, or a "Start over" that is undone. Only then is a refused or dropped change worth a notice.
 */
export function losesWork(local: PracticeProgress, problemId: string, row: ProblemProgress | null, held?: HeldRow): boolean {
  const of = (progress: PracticeProgress) => groupProgress(progress).find((group) => group.problemId === problemId)
  const mine = of(local)
  const theirs = row ? of(progressFromProblems([row])) : undefined
  if (theirs && held?.startedOver && held.run !== (row?.run ?? '')) return true
  if (!mine) return false
  const lacks = (steps: number[] | undefined, stored: number[] | undefined) => (steps ?? []).some((step) => !stored?.includes(step))
  return (
    lacks(mine.solvedSteps, theirs?.solvedSteps) ||
    lacks(mine.revealedSteps, theirs && [...theirs.solvedSteps, ...theirs.revealedSteps]) ||
    lacks(mine.attemptedSteps, theirs?.attemptedSteps) ||
    Object.entries(mine.maxRungs ?? {}).some(([step, rung]) => rung > (theirs?.maxRungs?.[step] ?? 0)) ||
    (!!mine.trippedUp && mine.trippedUp !== theirs?.trippedUp)
  )
}

/**
 * What the browser knows of the rows, with the marks it kept before rows had versions (the ids of problems with a change the
 * server had not answered). A mark names no version, so the change counts as made on the row as it is, and is sent again.
 */
export function heldWithOldMarks(held: Readonly<Record<string, HeldRow>>, marks: unknown, server: readonly ProblemProgress[]): Record<string, HeldRow> {
  const ids = Array.isArray(marks) ? marks.filter((id): id is string => typeof id === 'string') : []
  return { ...held, ...Object.fromEntries(ids.map((id) => [id, { ...(held[id] ?? rowAt(server, id)), unsaved: true }])) }
}

/**
 * What a browser holds after loading: the server's rows are authoritative for the problems they cover
 * (another device may have worked on them, or started one over), and local progress is kept for
 * problems of the practice the server has no row for yet. `toUpload` lists those local-only problems, to be sent once.
 * `held` is what the browser knows of the rows (`HeldRow`). Its own state of a problem stands in two cases: the row given is older
 * than one it has seen (a page the router kept from before a save), or it has an unanswered change and the row is still the one
 * the change was made on, or a later one of the same run. That later row can be the browser's own save whose answer was lost, so
 * the change is sent again with the version it was made on and the server decides (`savePracticeProgress`). `toResend` lists those
 * changes. A row of another run wins: the problem was started over elsewhere. `lost` lists the problems where that drops an
 * unanswered change the row lacks. The `held` returned goes with `merged`.
 * `seen` is the problems as they were when the browser last loaded: what it holds under a position is kept only for the same title.
 */
export function mergeServerProgress(
  local: PracticeProgress,
  server: ProblemProgress[],
  problems: readonly ProblemRef[],
  seen: readonly ProblemRef[],
  held: Readonly<Record<string, HeldRow>> = {}
): { merged: PracticeProgress; toUpload: ProblemProgress[]; toResend: string[]; lost: string[]; held: Record<string, HeldRow> } {
  const replaced = problems.filter(({ id, title }) => isPositionId(id) && !seen.some((problem) => problem.id === id && problem.title === title))
  // What is held under a position is about the problem that was there.
  const heldOf = (id: string): HeldRow | undefined => (replaced.some((problem) => problem.id === id) ? undefined : held[id])
  const mine = replaced.reduce((progress, { id }) => withoutProblem(progress, id), local)
  const standing = Object.fromEntries(
    problems.flatMap((problem) => {
      const mine = heldOf(problem.id)
      const row = rowAt(server, problem.id)
      return mine && (mine.version > row.version || (mine.unsaved && (mine.version === row.version || mine.run === row.run))) ? [[problem.id, mine]] : []
    })
  )
  const rows = server.filter((row) => !standing[row.problemId])
  const named = renameOldKeys(mine, problems)
  const lost = rows.filter((row) => heldOf(row.problemId)?.unsaved && losesWork(named, row.problemId, row, heldOf(row.problemId))).map((row) => row.problemId)
  const keep = groupProgress(named).filter(
    (group) => problems.some((problem) => problem.id === group.problemId) && !rows.some((row) => row.problemId === group.problemId)
  )
  return {
    merged: progressFromProblems([...rows, ...keep]),
    toUpload: keep.filter((group) => !standing[group.problemId]).map(uploadOf),
    toResend: Object.keys(standing).filter((id) => standing[id].unsaved),
    lost,
    held: { ...standing, ...Object.fromEntries(rows.map((row) => [row.problemId, { ...rowAt(server, row.problemId), unsaved: false }])) },
  }
}

/** Score of a finished problem: steps solved without a hint, over all its steps. */
export function problemScore(problem: Pick<ProblemProgress, 'solvedSteps' | 'hintedSteps'>, stepsTotal: number): number {
  if (stepsTotal <= 0) return 0
  const hinted = new Set(problem.hintedSteps)
  const clean = problem.solvedSteps.filter((step) => !hinted.has(step)).length
  return Math.min(1, clean / stepsTotal)
}

/** Every step is solved or shown. */
export function problemFinished(problem: Pick<ProblemProgress, 'solvedSteps' | 'revealedSteps'>, stepsTotal: number): boolean {
  if (stepsTotal <= 0) return false
  const closed = new Set([...problem.solvedSteps, ...problem.revealedSteps])
  return closed.size >= stepsTotal
}

/** Step positions cleaned for storage: whole numbers inside the problem, once each, solved over shown. */
export function cleanSteps(
  input: { solvedSteps: number[]; revealedSteps: number[]; hintedSteps: number[] },
  stepsTotal: number
): { solvedSteps: number[]; revealedSteps: number[]; hintedSteps: number[] } {
  const inside = (values: number[]) => sortedUnique(values.filter((value) => Number.isInteger(value) && value >= 0 && value < stepsTotal))
  const solvedSteps = inside(input.solvedSteps)
  return {
    solvedSteps,
    revealedSteps: inside(input.revealedSteps).filter((step) => !solvedSteps.includes(step)),
    hintedSteps: inside(input.hintedSteps),
  }
}

/** Step positions of one list, whole numbers inside the problem, once each. */
export const cleanStepList = (values: number[], stepsTotal: number): number[] =>
  sortedUnique(values.filter((value) => Number.isInteger(value) && value >= 0 && value < stepsTotal))

/** Rungs by step position: whole numbers 0 to 5 for steps inside the problem; anything else is dropped. */
export function cleanRungs(rungs: Record<string, number> | null | undefined, stepsTotal: number): Record<string, number> {
  const clean: Record<string, number> = {}
  for (const [step, rung] of Object.entries(rungs ?? {})) {
    const index = Number(step)
    if (Number.isInteger(index) && index >= 0 && index < stepsTotal && isRung(rung)) clean[String(index)] = rung
  }
  return clean
}

/** The union of two stored states of one problem (used when local progress is uploaded for the first time). */
export function unionSteps(
  a: { solvedSteps: number[]; revealedSteps: number[]; hintedSteps: number[] },
  b: { solvedSteps: number[]; revealedSteps: number[]; hintedSteps: number[] }
) {
  return {
    solvedSteps: sortedUnique([...a.solvedSteps, ...b.solvedSteps]),
    revealedSteps: sortedUnique([...a.revealedSteps, ...b.revealedSteps]),
    hintedSteps: sortedUnique([...a.hintedSteps, ...b.hintedSteps]),
  }
}
