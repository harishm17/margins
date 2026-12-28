/**
 * The way back from a detour out of practice (a worked example, the pages, the explainer): the link carries where the
 * student goes on to (`then`, with `problem` for practice), so the detour's own next button does not lose it. A problem is
 * named by its position and its title, as its progress is (`problemKey`): one rewritten meanwhile is not the one meant.
 * With no problem to recommend, the way back is the list, where the student chooses.
 */
export type Onward = { view: 'practice'; problem: { index: number; title: string } | null } | { view: 'quiz' }

/** What `?problem=` asks practice to open: a problem, by position and a mark of its title, or the list to choose from. */
export type ProblemTarget = { index: number; mark: string } | 'choose'

/** A short mark of a title for an address (FNV-1a). */
export function titleMark(title: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < title.length; i += 1) hash = Math.imul(hash ^ title.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

/** `href` with the way back in it. A link out of this topic (a review session, another topic) or into its practice ("Try an easier problem") is no detour and is left as it is. */
export function withOnward(href: string, topicId: string, onward: Onward): string {
  const url = new URL(href, 'http://margins.local')
  if (!url.pathname.endsWith(`/topics/${topicId}`) || url.searchParams.get('view') === 'practice') return href
  url.searchParams.set('then', onward.view)
  if (onward.view === 'practice') url.searchParams.set('problem', onward.problem ? `${onward.problem.index}-${titleMark(onward.problem.title)}` : 'choose')
  return `${url.pathname}${url.search}${url.hash}`
}

/** What `?problem=` names, or null when it names nothing. Practice opens a problem only when it is still the one there and unfinished. */
export function problemParam(value: string | undefined): ProblemTarget | null {
  if (value === 'choose') return value
  const [, index, mark] = value?.match(/^(\d{1,3})-([0-9a-z]{1,7})$/) ?? []
  return mark ? { index: Number(index), mark } : null
}

/** The next button of a view opened with `withOnward`, or null when its address names no way back. */
export function onwardLink(base: string, then: string | undefined, problem: string | undefined): { href: string; label: string } | null {
  if (then === 'quiz') return { href: `${base}?view=quiz`, label: 'Next: Quiz' }
  if (then !== 'practice') return null
  return { href: `${base}?view=practice${problemParam(problem) ? `&problem=${problem}` : ''}`, label: 'Next: Practice' }
}
