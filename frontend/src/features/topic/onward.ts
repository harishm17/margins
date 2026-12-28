/**
 * The way back from a detour out of practice (a worked example, the pages, the explainer): the link carries where the
 * student goes on to (`then`, with `problem` for practice), so the detour's own next button does not lose it.
 */
export type Onward = { view: 'practice'; problem: number } | { view: 'quiz' }

/** `href` with the way back in it. A link out of this topic (a review session, another topic) or into its practice ("Try an easier problem") is no detour and is left as it is. */
export function withOnward(href: string, topicId: string, onward: Onward): string {
  const url = new URL(href, 'http://margins.local')
  if (!url.pathname.endsWith(`/topics/${topicId}`) || url.searchParams.get('view') === 'practice') return href
  url.searchParams.set('then', onward.view)
  if (onward.view === 'practice') url.searchParams.set('problem', String(onward.problem))
  return `${url.pathname}${url.search}${url.hash}`
}

/** A problem's position from an address, or null when it is not one. Practice checks that the problem exists and is unfinished. */
export const problemParam = (value: string | undefined): number | null => (value && /^\d{1,3}$/.test(value) ? Number(value) : null)

/** The next button of a view opened with `withOnward`, or null when its address names no way back. */
export function onwardLink(base: string, then: string | undefined, problem: string | undefined): { href: string; label: string } | null {
  if (then === 'quiz') return { href: `${base}?view=quiz`, label: 'Next: Quiz' }
  if (then !== 'practice') return null
  const index = problemParam(problem)
  return { href: `${base}?view=practice${index === null ? '' : `&problem=${index}`}`, label: 'Next: Practice' }
}
