'use client'

import * as React from 'react'
import Link from 'next/link'
import { ArrowRight } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { apiFetch } from '@/lib/api/client'
import type { NextStep } from '@/lib/learning/next-step'
import { shortTime, startLabel } from '@/lib/learning/task-time'
import { browserTimeZone } from '@/lib/utils/timezone'
import { PROGRESS_MEASURE } from '@/lib/learning/progress-words'
import { cn } from '@/lib/utils'

type Loaded = { step: NextStep | null }

/** This card follows a score, so a topic progress figure on it says what it measures: 52% beside a 100% exam is not a contradiction. */
const measured = (reason: string) =>
  reason.toLowerCase().includes(PROGRESS_MEASURE.topic.toLowerCase()) ? `${PROGRESS_MEASURE.topic} counts all your answers on a topic, not only today's.` : null

/**
 * How every planned task ends: what is next today, with its button, or that today is finished and what the next day starts
 * with. The step is the one Today shows, read again now that this task is done (GET /next-actions), so the two agree.
 *
 * `quiet` is for a task whose own path goes on (recall leads to practice): that is the screen's main button, and this row
 * keeps a plain one.
 */
export function NextToday({ courseId, quiet = false, className }: { courseId: string; quiet?: boolean; className?: string }) {
  const [loaded, setLoaded] = React.useState<Loaded | null>(null)
  const headingId = React.useId()
  const todayHref = `/courses/${courseId}`

  React.useEffect(() => {
    const controller = new AbortController()
    apiFetch<{ step: NextStep }>(`/api/projects/${courseId}/next-actions?tz=${encodeURIComponent(browserTimeZone())}`, { signal: controller.signal })
      .then(({ step }) => setLoaded({ step }))
      // Without an answer the way on is Today itself, which shows the same thing.
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ step: null })
      })
    return () => controller.abort()
  }, [courseId])

  const step = loaded?.step ?? null
  const action = step?.kind === 'work' ? step.action : null
  const back = (
    <Button asChild variant={quiet || action ? 'link' : 'primary'} className={quiet || action ? 'px-0 pointer-coarse:min-h-11' : undefined}>
      <Link href={todayHref}>Back to Today</Link>
    </Button>
  )

  return (
    <section aria-labelledby={headingId} aria-busy={loaded === null} className={cn('border-t border-border-strong pt-5', className)} data-testid="next-today">
      {loaded === null ? (
        <>
          <h2 id={headingId} className="text-small font-medium text-fg-2">
            Next today
          </h2>
          <div className="mt-2 min-h-[92px] sm:min-h-14">
            <Skeleton className="h-6 w-56" />
            <Skeleton className="mt-2 h-4 w-72 max-w-full" />
          </div>
        </>
      ) : step && action ? (
        <>
          <h2 id={headingId} className="text-small font-medium text-fg-2">
            Next today
          </h2>
          <div className="mt-1 flex min-h-14 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
            <div className="min-w-0">
              <p className="text-task text-fg">{step.title}</p>
              <p className="mt-0.5 text-small text-fg-2">{[step.partLabel ? `${step.partLabel}.` : null, step.reason, measured(step.reason)].filter(Boolean).join(' ')}</p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 max-sm:flex-col max-sm:items-stretch">
              <Button asChild variant={quiet ? 'secondary' : 'primary'} size="lg">
                <Link href={action.href}>
                  {startLabel(action.itemKind, step.etaLabel)}
                  <ArrowRight aria-hidden="true" className="size-4" />
                </Link>
              </Button>
            </div>
          </div>
          <div className="mt-2">{back}</div>
        </>
      ) : (
        <div className="flex min-h-14 flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="min-w-0">
            <h2 id={headingId} className="text-task text-fg">
              {step?.kind === 'reviews_due' && step.doneToday > 0 ? "Today's plan is done." : step?.kind === 'clear' ? `${step.title}.` : 'Today shows what to do next.'}
            </h2>
            {step?.kind === 'clear' && step.later ? <p className="mt-0.5 text-small text-fg-2">{step.reason}</p> : null}
            {step?.kind === 'reviews_due' && step.action ? (
              <p className="mt-0.5 text-small text-fg-2">
                {step.dueCount === 1 ? 'One review is' : `${step.dueCount} reviews are`} still due. If you have time:{' '}
                <Link href={step.action.href} className="rounded-chip text-fg underline underline-offset-[3px]">
                  {step.title}
                </Link>
                {step.etaLabel ? `, ${shortTime(step.etaLabel)}.` : '.'}
              </p>
            ) : null}
          </div>
          <div className="shrink-0">{back}</div>
        </div>
      )}
    </section>
  )
}
