import { firstTryRecord, hintCostLabel, type HintCost } from '@/lib/learning/help-policy'
import type { LastProblem, PracticeProblemState } from '@/lib/learning/practice-next'
import type { Rung } from '@/lib/learning/practice-evidence'
import { practiceStepKey, type PracticeProgress } from './practice-keys'
import type { PracticeProblem } from './types'

/** What the practice view reads off a problem's steps and the stored progress. `idk`: the I don't know button was pressed. */
export type Feedback = { key: string; kind: 'correct' | 'incorrect' | 'revealed' | 'idk' }

export const stepKeys = (problem: PracticeProblem, problemIndex: number) =>
  problem.steps.map((_step, stepIndex) => practiceStepKey(problemIndex, problem.title, stepIndex))

export function stepStatus(progress: PracticeProgress, key: string): 'solved' | 'revealed' | 'open' {
  if (progress.solved.includes(key)) return 'solved'
  if (progress.revealed.includes(key)) return 'revealed'
  return 'open'
}

export function problemDone(progress: PracticeProgress, problem: PracticeProblem, problemIndex: number): boolean {
  return stepKeys(problem, problemIndex).every((key) => stepStatus(progress, key) !== 'open')
}

export function problemSolved(progress: PracticeProgress, problem: PracticeProblem, problemIndex: number): boolean {
  return stepKeys(problem, problemIndex).every((key) => stepStatus(progress, key) === 'solved')
}

/** What opening a hint costs, in words beside its button (spec 18.4); nothing when it costs nothing more. The kinds come from the one help policy. */
export const HINT_COST_COPY: Record<HintCost, string> = {
  still_counts_harder: 'this step then counts for less',
  counts_as_miss: 'this step will count as a miss',
  no_extra_cost: '',
}

export const hintCostCopy = (index: 0 | 1 | 2, state: { attempted: boolean; failedFirstTry: boolean }): string => HINT_COST_COPY[hintCostLabel(index, state)]

/**
 * Whether the step is already a failed first try, so that more help costs nothing more (spec 18.4): an I don't know, help
 * above locate, a second check, a wrong check on a two-option choice. One wrong check with at most locate is still open.
 */
export function stepFailedFirstTry(step: { checks: number; rung: number; dontKnow: boolean; twoOption: boolean }): boolean {
  const record = firstTryRecord({
    checks: step.checks,
    firstCheckCorrect: false,
    solvedOnCheck: null,
    helpRungBeforeSolve: Math.min(5, Math.max(0, step.rung)) as Rung,
    twoOption: step.twoOption,
    dontKnow: step.dontKnow,
    revealed: false,
    workedDelivered: false,
    finished: false,
  })
  return !!record && record.decided && record.assistance === 1
}

/** How the problem just finished went, for `nextPracticeProblem` (spec 18.6). */
export function lastProblemOf(progress: PracticeProgress, problem: PracticeProblem, problemIndex: number): LastProblem {
  const keys = stepKeys(problem, problemIndex)
  const rungs = keys.map((key) => progress.rungs[key] ?? 0)
  const badly = keys.map((key, i) => rungs[i] >= 3 || progress.idk.includes(key) || progress.revealed.includes(key))
  return {
    index: problemIndex,
    anyRung3: rungs.some((rung) => rung >= 3),
    idk: keys.some((key) => progress.idk.includes(key)),
    // Show answer, or the worked example delivered (rung 5).
    surrendered: keys.some((key, i) => progress.revealed.includes(key) || rungs[i] >= 5),
    allFirstTry: keys.length > 0 && keys.every((key, i) => progress.firstTry.includes(key) && progress.solved.includes(key) && rungs[i] === 0),
    struggledConceptIds: [...new Set(problem.steps.flatMap((step, i) => (badly[i] ? step.conceptIds : [])))],
  }
}

/** Every problem as `nextPracticeProblem` reads it. An unfinished one counts for its open steps only: a step already done tests nothing again. */
export function problemStates(progress: PracticeProgress, problems: PracticeProblem[]): PracticeProblemState[] {
  return problems.map((problem, index) => {
    const keys = stepKeys(problem, index)
    const finished = problemDone(progress, problem, index)
    return {
      difficulty: problem.difficulty,
      finished,
      conceptIds: [...new Set(problem.steps.flatMap((step, i) => (stepStatus(progress, keys[i]) === 'open' ? step.conceptIds : [])))],
      struggledConceptIds: finished ? lastProblemOf(progress, problem, index).struggledConceptIds : [],
    }
  })
}
