import { isPositionId, type ProblemRef } from './practice-keys'

/**
 * The way back from a detour out of practice (a worked example, the pages, the explainer): the link carries where the
 * student goes on to (`then`, with the `problem` for practice), so the detour's own next button does not lose it.
 * With no problem to recommend, the way back is the list, where the student chooses.
 */
export type Onward = { view: 'practice'; problem: ProblemRef | null } | { view: 'quiz' }

/** `?problem=` for the list to choose from. */
const CHOOSE = 'choose'

/** A problem in an address: its id, and its title when the id is only a position, which the problem that replaces it may have too. */
const addressOf = ({ id, title }: ProblemRef): string => (isPositionId(id) ? `${id}|${title}` : id)

/** `href` with the way back in it. A link out of this topic (a review session, another topic) or into its practice ("Try an easier problem") is no detour and is left as it is. */
export function withOnward(href: string, topicId: string, onward: Onward): string {
  const url = new URL(href, 'http://margins.local')
  if (!url.pathname.endsWith(`/topics/${topicId}`) || url.searchParams.get('view') === 'practice') return href
  url.searchParams.set('then', onward.view)
  if (onward.view === 'practice') url.searchParams.set('problem', onward.problem ? addressOf(onward.problem) : CHOOSE)
  return `${url.pathname}${url.search}${url.hash}`
}

/** Where practice opens for a `?problem=`: at that problem while it is there and unfinished, else at the list. Null when the address asks for nothing. */
export function practiceStart(asked: string | undefined, problems: readonly (ProblemRef & { done: boolean })[]): { index: number } | 'choose' | null {
  if (!asked) return null
  const index = asked === CHOOSE ? -1 : problems.findIndex((problem) => addressOf(problem) === asked && !problem.done)
  return index >= 0 ? { index } : 'choose'
}

/** The next button of a view opened with `withOnward`, or null when its address names no way back. */
export function onwardLink(base: string, then: string | undefined, problem: string | undefined): { href: string; label: string } | null {
  if (then === 'quiz') return { href: `${base}?view=quiz`, label: 'Next: Quiz' }
  if (then !== 'practice') return null
  return { href: `${base}?view=practice${problem ? `&problem=${encodeURIComponent(problem)}` : ''}`, label: 'Next: Practice' }
}
