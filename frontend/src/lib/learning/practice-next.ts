/**
 * The next practice problem (spec 18.6): support follows how the problem just finished went. Pure.
 *
 * - After a problem with any step at rung 3 or higher, an "I don't know" or a surrender, looking forward from the one just
 *   finished and wrapping: an easier problem with an open step on a concept that went badly; else one at the same level, with
 *   support (a worked example, or the pages) offered first; else the first easier problem on any idea; else another idea at
 *   the same level, with support first. A concept that went badly on two finished problems of this level has failed its
 *   same-level retest: a problem of this level is not chosen for it, though one may be for another concept that went badly.
 * - When only harder problems, or this level on an idea that failed its retest, are open, none is recommended: support is,
 *   and the student chooses.
 * - After a problem where every step was right first time, the first unfinished problem of higher difficulty.
 * - Otherwise the next unfinished problem in order.
 */

export type PracticeDifficulty = 'easy' | 'medium' | 'hard'

export type PracticeProblemState = {
  difficulty: string | null
  finished: boolean
  /** The concepts of the problem's open steps (a step without its own carries the problem's); none once it is finished. */
  conceptIds: string[]
  /** For a finished problem, the concepts of its steps that went badly. */
  struggledConceptIds: string[]
}

export type LastProblem = {
  /** Position of the problem that was just finished. */
  index: number
  /** Any step needed the Connect hint or more. */
  anyRung3: boolean
  idk: boolean
  surrendered: boolean
  /** Every step was right on the first check with no help. */
  allFirstTry: boolean
  /** The concepts of the steps that went badly (rung 3 or higher, "I don't know", a surrender). */
  struggledConceptIds: string[]
}

export type NextProblem = {
  /** The problem to go to; null when every problem is finished, or when none still open is fit to recommend after a struggle. */
  index: number | null
  /** Support on `focusConceptId` (a worked example, or its pages when no example covers it) is recommended before the problem. */
  supportFirst: boolean
  /** The problem practises a concept that went badly on the one just finished. */
  sameIdea: boolean
  /** The concept the support should open on: the one the retest shares, else the first that went badly. */
  focusConceptId: string | null
}

const RANK: Record<PracticeDifficulty, number> = { easy: 0, medium: 1, hard: 2 }

/** A problem with no stated difficulty, or one this does not know, is a medium one. */
export const difficultyRank = (difficulty: string | null): number => RANK[(difficulty as PracticeDifficulty | null) ?? 'medium'] ?? RANK.medium

export function nextPracticeProblem(problems: PracticeProblemState[], last: LastProblem): NextProblem {
  const open = problems
    .map((problem, index) => ({ index, conceptIds: problem.conceptIds, rank: difficultyRank(problem.difficulty) }))
    .filter(({ index }) => !problems[index].finished && index !== last.index)
  const here = difficultyRank(problems[last.index]?.difficulty ?? null)
  // After the last problem it wraps to the first one still open.
  const forward = [...open.filter(({ index }) => index > last.index), ...open.filter(({ index }) => index < last.index)]
  const plain = (index: number | null, supportFirst = false, focusConceptId: string | null = null): NextProblem => ({ index, supportFirst, sameIdea: false, focusConceptId })
  if (last.anyRung3 || last.idk || last.surrendered) {
    const bad = last.struggledConceptIds
    const badHere = problems.flatMap((problem, index) =>
      index === last.index ? bad : problem.finished && difficultyRank(problem.difficulty) === here ? problem.struggledConceptIds : []
    )
    const retestFailed = new Set(badHere.filter((id, at) => badHere.indexOf(id) !== at))
    const easier = forward.filter(({ rank }) => rank < here)
    const sameLevel = forward.filter(({ rank }) => rank === here)
    for (const { index, rank, conceptIds } of [...easier, ...sameLevel]) {
      const shared = bad.find((id) => conceptIds.includes(id) && (rank < here || !retestFailed.has(id)))
      if (shared) return { index, supportFirst: rank === here, sameIdea: true, focusConceptId: shared }
    }
    const focus = bad[0] ?? null
    const anyEasier = open.find(({ rank }) => rank < here)
    if (anyEasier) return plain(anyEasier.index, false, focus)
    const other = sameLevel.find(({ conceptIds }) => !conceptIds.some((id) => retestFailed.has(id)))
    return plain(other?.index ?? null, true, focus)
  }
  const harder = last.allFirstTry ? open.find(({ rank }) => rank > here) : undefined
  return plain((harder ?? forward[0])?.index ?? null)
}
