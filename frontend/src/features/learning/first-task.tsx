import Link from 'next/link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { touchStandaloneLink } from '@/components/ui/styles'
import type { NextStep } from '@/lib/learning/next-step'
import { startLabel } from '@/lib/learning/task-time'
import { cn } from '@/lib/utils'

/** The one thing to do now, with the page's only main button: on a course's Today, and on Home with the course it belongs to. */
export function FirstTask({ next, course }: { next: NextStep; /** Named above the task on a page that is not the course's own. */ course?: { id: string; name: string } }) {
  const Heading = course ? 'h2' : 'h3'
  const isTask = next.kind === 'work' || next.kind === 'reviews_due'
  const label = isTask ? startLabel(next.kind === 'reviews_due' ? 'review' : next.action?.itemKind, next.etaLabel) : next.action?.verb
  return (
    <div className="flex flex-col gap-4 border-t-2 border-fg py-6 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0">
        {course ? (
          <p className="mb-1 text-small text-fg-2">
            Up next in{' '}
            <Link href={`/courses/${course.id}`} className={cn('break-words rounded-chip text-fg underline-offset-[3px] hover:underline', touchStandaloneLink)}>
              {course.name}
            </Link>
            {next.exam.label ? <span className="text-fg-3">, {next.exam.label.charAt(0).toLowerCase() + next.exam.label.slice(1)}</span> : null}
          </p>
        ) : null}
        <Heading className="break-words text-task text-fg">{next.title}</Heading>
        <p className="mt-1 max-w-measure text-body text-fg-2">
          {next.reason}
          {next.partLabel ? ` ${next.partLabel}.` : null}
        </p>
        {next.overBudgetLabel ? (
          <Badge tone="warning" className="mt-2">
            {next.overBudgetLabel}
          </Badge>
        ) : null}
      </div>
      {next.action ? (
        <Button asChild size="lg" variant={next.kind === 'clear' ? 'secondary' : 'primary'} className="shrink-0 self-start px-4 max-sm:w-full">
          <Link href={next.action.href}>{label}</Link>
        </Button>
      ) : null}
    </div>
  )
}
