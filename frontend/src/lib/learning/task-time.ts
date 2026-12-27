import type { PlanItemKind } from './plan'

/** How a task's time is written, for the plan's copy and for the screens in the browser (no imports from the planner itself). */

/** A review is booked as a block of time and is often shorter, so its time is a limit and not an estimate. */
export const etaOf = (item: { kind: PlanItemKind; minutes: number }) => `${item.kind === 'review' ? 'Up to' : 'About'} ${item.minutes} min`

/** The time in a row or a button: "15 min", "up to 10 min". */
export const shortTime = (etaLabel: string) => etaLabel.replace(/^About /, '').replace(/^Up/, 'up')

/** The main button of a task: "Start quiz · 15 min", "Start review · up to 10 min". A mock exam opens the form that makes it, so its time is not the button's. */
export function startLabel(kind: PlanItemKind | undefined, etaLabel: string | null): string {
  if (kind === 'mixed' || kind === 'unit_mock' || kind === 'full_mock') return 'Create the exam'
  const start = kind === 'review' ? 'Start review' : kind === 'quiz' ? 'Start quiz' : 'Start'
  return etaLabel ? `${start} · ${shortTime(etaLabel)}` : start
}
