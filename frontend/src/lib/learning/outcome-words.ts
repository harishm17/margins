/**
 * The words for how one answer went, so the same result reads the same on every screen. "I don't know" is a fine answer
 * (spec 18.3), so it never gets the word or the colour of a mistake: it reads "Here's what to learn" (or "To learn" where
 * space is tight) in a neutral tone. Pure.
 */

export type Outcome = {
  /** The answer was fully right. */
  correct?: boolean
  /** Some of the answer was right. */
  partly?: boolean
  /** The student chose "I don't know" (or typed it): no answer on purpose. */
  idk?: boolean
}

/** `short` is for badges and rows, where "Right" and "To learn" fit better than the full words. */
export function outcomeLabel(outcome: Outcome, form: 'full' | 'short' = 'full'): string {
  if (outcome.idk) return form === 'short' ? 'To learn' : "Here's what to learn"
  if (outcome.correct) return form === 'short' ? 'Right' : 'Correct'
  if (outcome.partly) return 'Partly'
  return 'Not quite'
}

const LEADING_VERDICT = /^\s*(?:correct|right|that(?:'|\u2019)s right|that is right|not quite|not right|incorrect|wrong)\s*[.!:]+\s+(?=\S)/i

/**
 * Written feedback without a verdict at its start ("Not quite. Think about..." becomes "Think about..."), for the places that
 * already show the verdict as a title. Only a verdict that is a sentence of its own goes; the rest is never touched. "Yes" and "No"
 * stay: they can be the answer itself ("No. It has an odd cycle"), or an abbreviation ("No. of comparisons").
 */
export function withoutVerdict<T extends string | null | undefined>(text: T): T {
  if (!text) return text
  const rest = text.replace(LEADING_VERDICT, '')
  return (rest === text ? text : rest.charAt(0).toUpperCase() + rest.slice(1)) as T
}
