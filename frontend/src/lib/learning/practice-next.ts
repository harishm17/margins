/**
 * The next practice problem (spec 18.6): support follows how the problem just finished went. Pure.
 *
 * - After a problem with any step at rung 3 or higher, an "I don't know" or a surrender, the idea that went badly is tried
 *   again straight away on a new problem, looking forward from the one just finished and wrapping: first an unfinished
 *   problem with a step on one of those concepts at lower difficulty; else one at the same difficulty, with one worked
 *   through offered first, unless that concept already went badly on another finished problem (the same-level retest is
 *   given once). With no such problem, the first unfinished problem of lower difficulty; when there is none, the next in
 *   order, with one worked through offered first. A harder problem is never the retest after a struggle.
 * - After a problem where every step was right first time, the first unfinished problem of higher difficulty.
 * - Otherwise the next unfinished problem in order.
 */

export type PracticeDifficulty = 'easy' | 'medium' | 'hard'

export type PracticeProblemState = {
  difficulty: string | null
  finished: boolean
  /** The concepts the problem's steps practise (a step without its own carries the problem's). */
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
  /** The problem to go to, or null when every problem is finished. */
  index: number | null
  /** "See one worked through first" is the recommended first step. */
  offerExample: boolean
  /** The problem practises a concept that went badly on the one just finished. */
  sameIdea: boolean
  /** The concept the worked example should open on: the one the retest shares, else the first that went badly. */
  focusConceptId: string | null
}

const RANK: Record<PracticeDifficulty, number> = { easy: 0, medium: 1, hard: 2 }

/** A problem with no stated difficulty, or one this does not know, is a medium one. */
export const difficultyRank = (difficulty: string | null): number => RANK[(difficulty as PracticeDifficulty | null) ?? 'medium'] ?? RANK.medium

export function nextPracticeProblem(problems: PracticeProblemState[], last: LastProblem): NextProblem {
  const open = problems.map((problem, index) => ({ problem, index })).filter(({ problem, index }) => !problem.finished && index !== last.index)
  const here = difficultyRank(problems[last.index]?.difficulty ?? null)
  // After the last problem it wraps to the first one still open.
  const forward = [...open.filter(({ index }) => index > last.index), ...open.filter(({ index }) => index < last.index)]
  const inOrder = forward[0]
  const struggled = last.anyRung3 || last.idk || last.surrendered
  const plain = (index: number | null, offerExample: boolean, focusConceptId: string | null = null): NextProblem => ({ index, offerExample, sameIdea: false, focusConceptId })
  if (struggled) {
    const firstBad = last.struggledConceptIds[0] ?? null
    // Concepts that also went badly on another finished problem have had their same-level retest.
    const hadRetest = new Set(problems.flatMap((problem, index) => (problem.finished && index !== last.index ? problem.struggledConceptIds : [])))
    const shared = (problem: PracticeProblemState, ids: string[]) => ids.find((id) => problem.conceptIds.includes(id)) ?? null
    for (const { problem, index } of forward) {
      const id = difficultyRank(problem.difficulty) < here ? shared(problem, last.struggledConceptIds) : null
      if (id) return { index, offerExample: false, sameIdea: true, focusConceptId: id }
    }
    const notRetested = last.struggledConceptIds.filter((id) => !hadRetest.has(id))
    for (const { problem, index } of forward) {
      const id = difficultyRank(problem.difficulty) === here ? shared(problem, notRetested) : null
      if (id) return { index, offerExample: true, sameIdea: true, focusConceptId: id }
    }
    const easier = open.find(({ problem }) => difficultyRank(problem.difficulty) < here)
    if (easier) return plain(easier.index, false, firstBad)
    return plain(inOrder?.index ?? null, true, firstBad)
  }
  if (last.allFirstTry) {
    const harder = open.find(({ problem }) => difficultyRank(problem.difficulty) > here)
    if (harder) return plain(harder.index, false)
  }
  return plain(inOrder?.index ?? null, false)
}
