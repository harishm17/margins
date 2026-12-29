'use client'

import * as React from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { ArrowRight, CaretDown, Check } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { useTabPin } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import type { ActivityKind } from '@/lib/learning/next-activity'
import { activityLabel, opensHere } from './activity-copy'
import { useTopic } from './topic-provider'
import { useTopicView } from './use-topic-view'
import { SHORT_LABELS, TOOL_VIEWS, VIEW_LABELS, type PathView } from './types'
import { formatScore } from '@/lib/format'

/** A quiz score under this is "taken, not passed yet": the step is finished, but its mark does not say well done. */
export const QUIZ_LOW_SCORE = 70

/**
 * The mark of a finished step: a tick, and "Completed" for a screen reader. A step that is not finished has none.
 * A quiz finished under 70% has an amber tick and says its score.
 */
export function StepMark({ done, lowScore = null }: { done: boolean; lowScore?: number | null }) {
  if (!done) return null
  return (
    <span role="img" aria-label={lowScore !== null ? `Taken, ${formatScore(lowScore)}` : 'Completed'} className={cn('inline-flex', lowScore !== null ? 'text-warning' : 'text-accent')}>
      <Check aria-hidden="true" weight="bold" className="size-4" />
    </span>
  )
}

/** The text part of a step's status (a count, a score): shown on a wide screen, read out on a phone. */
export function StepStatus({ children }: { children: React.ReactNode }) {
  return <span className="tabular max-sm:sr-only">{children}</span>
}

/** The tools at the right end of the path on a wide screen: Examples, Explainer, Voice. A phone has them in the topic's "…" menu. */
export function ToolLinks({ courseId, topicId }: { courseId: string; topicId: string }) {
  const view = useTopicView()
  const pin = useTabPin()
  return (
    <div role="group" aria-label="Tools" className="flex h-full gap-5 max-sm:hidden">
      {TOOL_VIEWS.map((id) => (
        <Link
          key={id}
          href={`/courses/${courseId}/topics/${topicId}?view=${id}`}
          scroll={false}
          onClick={(event) => pin(event, id)}
          aria-current={view === id ? 'page' : undefined}
          className="relative inline-flex h-full items-center text-body text-fg-2 transition-colors duration-120 hover:text-fg aria-[current=page]:font-semibold aria-[current=page]:text-fg aria-[current=page]:after:absolute aria-[current=page]:after:inset-x-0 aria-[current=page]:after:bottom-0 aria-[current=page]:after:h-0.5 aria-[current=page]:after:bg-fg"
        >
          {SHORT_LABELS[id]}
        </Link>
      ))}
    </div>
  )
}

/**
 * What to do next on this topic, in the words of the next-activity selector (spec §8.1): its reason and a link, one quiet line.
 * It shows only where the open view has no action
 * of its own that leads on (a tool, or the step a next activity that is no step lands on: see `nextLineShows`, which the
 * path bar asks before it draws this). It is left out on the page it points to, and while something is in progress (a quiz being
 * taken, a practice problem under way, a recall being written). Once the activity is finished the line is back with the
 * refreshed next activity (the layout reads it again after every submit), when that is somewhere else.
 */
export function NextActivityCard({ next }: { next: { kind: ActivityKind; reason: string; href: string } }) {
  const pathname = usePathname()
  const search = useSearchParams()
  const { inProgress } = useTopic()
  if (inProgress || next.kind === 'start' || opensHere(next.href, pathname, search)) return null
  // One block on every width: the tag and the reason (two lines at most on a phone), then the way in under it on a phone, beside it on a wide screen.
  return (
    <section aria-label="Next on this topic" className="mt-3 flex flex-col items-start gap-y-0.5 text-small text-fg-2 sm:mt-4 sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-3">
      <p className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium text-fg">{next.kind === 'done_for_now' ? 'For now' : 'Next'}</span>
        <span className="min-w-0">{next.reason}</span>
      </p>
      <Button asChild variant="link" size="sm" className="shrink-0 px-0">
        <Link href={next.href}>
          {activityLabel(next)}
          <ArrowRight aria-hidden="true" className="size-4" />
        </Link>
      </Button>
    </section>
  )
}

export type PhoneStep = {
  id: PathView
  href: string
  done: boolean
  next: boolean
  /** A short status after the name: "3/8", "82%", "Being written"; null when there is none. */
  status: string | null
  /** A quiz taken under QUIZ_LOW_SCORE: the marker says its score. */
  lowScore: number | null
}

/**
 * The path on a phone: one line, "Step 2 of 5: Read", that opens the five steps in a sheet, instead of a five-tab strip
 * that takes a row of the screen on every step. The tools (Examples, Explainer, Voice) stand under the steps as "Study aids";
 * on one of them the line names it. The list has the same links and marks as the wide screen's path, and is named "Topic path".
 */
export function PhonePath({ steps, view, base, className }: { steps: PhoneStep[]; view: string; /** The topic's own address. */ base: string; className?: string }) {
  const [open, setOpen] = React.useState(false)
  const at = steps.findIndex((step) => step.id === view)
  const label = at >= 0 ? `Step ${at + 1} of ${steps.length}: ${VIEW_LABELS[steps[at].id]}` : VIEW_LABELS[view as keyof typeof VIEW_LABELS] ?? 'Topic'
  return (
    <div className={cn('border-b border-border', className)}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        data-testid="phone-path"
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-control text-left text-body-strong text-fg"
      >
        <span className="min-w-0 break-words">{label}</span>
        <span className="inline-flex shrink-0 items-center gap-1 text-small font-normal text-fg-2">
          Steps
          <CaretDown aria-hidden="true" className="size-3.5" />
        </span>
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Steps in this topic</SheetTitle>
            <SheetDescription>Go in order, or jump to any step.</SheetDescription>
          </SheetHeader>
          <nav aria-label="Topic path" className="overflow-y-auto px-3 py-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <ol className="flex flex-col">
              {steps.map((step) => (
                <li key={step.id}>
                  <SheetClose asChild>
                    <Link
                      href={step.href}
                      scroll={false}
                      aria-current={step.id === view ? 'page' : undefined}
                      className="flex min-h-12 items-center gap-3 rounded-control px-2 text-body text-fg hover:bg-surface-2 aria-[current=page]:bg-surface-2 aria-[current=page]:font-medium"
                    >
                      <span className="inline-flex size-4 shrink-0">
                        <StepMark done={step.done} lowScore={step.lowScore} />
                      </span>
                      <span className="min-w-0 flex-1 break-words">{VIEW_LABELS[step.id]}</span>
                      {step.status ? <span className="shrink-0 text-small text-fg-2 tabular">{step.status}</span> : null}
                      {step.next ? <span className="shrink-0 text-small text-fg-2">Next</span> : null}
                    </Link>
                  </SheetClose>
                </li>
              ))}
            </ol>
            <h3 id="study-aids" className="mt-3 border-t border-border px-2 pb-1 pt-4 text-small font-medium text-fg-2">
              Study aids
            </h3>
            <ul aria-labelledby="study-aids" className="flex flex-col">
              {TOOL_VIEWS.map((id) => (
                <li key={id}>
                  <SheetClose asChild>
                    <Link
                      href={`${base}?view=${id}`}
                      scroll={false}
                      aria-current={id === view ? 'page' : undefined}
                      className="flex min-h-12 items-center rounded-control px-2 text-body text-fg hover:bg-surface-2 aria-[current=page]:bg-surface-2 aria-[current=page]:font-medium"
                    >
                      {VIEW_LABELS[id]}
                    </Link>
                  </SheetClose>
                </li>
              ))}
            </ul>
          </nav>
        </SheetContent>
      </Sheet>
    </div>
  )
}
