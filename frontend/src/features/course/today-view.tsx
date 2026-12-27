import Link from 'next/link'
import { CaretRight, Check } from '@phosphor-icons/react/dist/ssr'
import { Page } from '@/components/shell/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { sheet } from '@/components/ui/margin-sheet'
import { touchStandaloneLink } from '@/components/ui/styles'
import { FOCUS_REASONS } from '@/features/review/progress-copy'
import { newTopicsLabel } from '@/lib/course-setup'
import { pluralize } from '@/lib/format'
import type { NextStep } from '@/lib/learning/next-step'
import { dayLabel, type DescribedPlanItem } from '@/lib/learning/plan-copy'
import { minutesLabel } from '@/lib/learning/plan-settings'
import { reviewSessionHref } from '@/lib/learning/review-links'
import { shortTime, startLabel } from '@/lib/learning/task-time'
import { masteryLabel, masteryLevel, masteryPercent } from '@/lib/mastery'
import { cn } from '@/lib/utils'
import type { TodayData } from '@/server/queries/course'
import type { CourseShell } from '@/server/queries/courses'
import { BuildingContent } from './building-content'
import { CourseMenu } from './course-menu'
import { ExamDateLine } from './exam-date-line'
import { RefreshOnFocus } from './refresh-on-focus'
import { SampleCreditNote } from './sample-credit'

const headingLink = cn('shrink-0 rounded-chip text-small font-medium text-accent-soft-fg underline-offset-[3px] hover:underline', touchStandaloneLink)

/** "16 days to your exam". Null without a date ahead: the course's name is the title then. */
function examTitle(exam: TodayData['exam']): string | null {
  if (!exam) return null
  if (exam.days === 0) return 'Your exam is today'
  if (exam.days === 1) return 'Your exam is tomorrow'
  return `${exam.days} days to your exam`
}

/** What is left of today, beside the heading: "3 tasks · 60 min", then "1 done · 50 min to go". */
function dayCount(next: NextStep): string | null {
  if (next.kind !== 'work') return next.doneToday > 0 ? `${next.doneToday} done` : null
  const time = `${next.minutesLeft} min`
  return next.doneToday > 0 ? `${next.doneToday} done · ${time} to go` : `${pluralize(1 + next.then.length, 'task')} · ${time}`
}

/** The one thing to do now, with the page's only main button. */
function FirstTask({ next }: { next: NextStep }) {
  const isTask = next.kind === 'work' || next.kind === 'reviews_due'
  const label = isTask ? startLabel(next.kind === 'reviews_due' ? 'review' : next.action?.itemKind, next.etaLabel) : next.action?.verb
  return (
    <div className="flex flex-col gap-4 border-t-2 border-fg py-6 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <h3 className="break-words text-task text-fg">{next.title}</h3>
        <p className="mt-1 max-w-[60ch] text-body text-fg-2">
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

function TaskRow({ item }: { item: DescribedPlanItem }) {
  return (
    <li className="border-t border-border last:border-b">
      <Link href={item.href} className="group flex min-h-11 items-center gap-4 py-[11px]">
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[15px] font-medium leading-[22px] text-fg underline-offset-[3px] group-hover:underline">{item.title}</span>
          <span className="block text-small text-fg-2">
            {item.reason}
            {item.partLabel ? ` ${item.partLabel}.` : null}
            {item.overBudgetLabel ? ` ${item.overBudgetLabel}.` : null}
          </span>
        </span>
        <span className="shrink-0 text-small tabular text-fg-3">{shortTime(item.etaLabel)}</span>
        <CaretRight aria-hidden="true" className="size-4 shrink-0 text-fg-3" />
      </Link>
    </li>
  )
}

/** What was finished today stays in the list, ticked, so the day can be seen going down. */
function DoneRow({ item }: { item: DescribedPlanItem }) {
  return (
    <li className="flex min-h-11 items-center gap-3 border-t border-border py-[11px] last:border-b">
      <Check aria-hidden="true" weight="bold" className="size-4 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 break-words text-[15px] leading-[22px] text-fg-2">{item.title}</span>
      <span className="shrink-0 text-small text-fg-3">Done</span>
    </li>
  )
}

function TodayTasks({ courseId, next }: { courseId: string; next: NextStep }) {
  const base = `/courses/${courseId}`
  const count = dayCount(next)
  const rows = next.then.length + next.doneItems.length
  const waiting =
    next.kind === 'work' && next.deferredDue > 0
      ? `${next.deferredDue === 1 ? '1 more review is' : `${next.deferredDue} more reviews are`} due and not in today's plan, so ${next.deferredDue === 1 ? 'it comes' : 'they come'} first tomorrow.`
      : null
  return (
    <section aria-labelledby="today-heading">
      <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 id="today-heading" className="text-heading text-fg">
          Today
        </h2>
        {count ? <p className="text-small tabular text-fg-3">{count}</p> : null}
      </div>
      <FirstTask next={next} />
      {rows > 0 ? (
        <ul>
          {next.then.map((item) => (
            <TaskRow key={item.id} item={item} />
          ))}
          {next.doneItems.map((item) => (
            <DoneRow key={item.id} item={item} />
          ))}
        </ul>
      ) : null}
      {waiting || (next.kind === 'reviews_due' && next.dueCount > 1) ? (
        <p className={cn('text-small text-fg-2', rows > 0 && 'mt-3')}>
          {waiting}{' '}
          <Link href={`${base}/review`} className={cn('rounded-chip text-fg underline underline-offset-[3px]', touchStandaloneLink)}>
            {waiting ? 'Open Review' : `See all ${next.dueCount} due reviews`}
          </Link>
        </p>
      ) : null}
      {next.exam.short && next.exam.shortMessage ? (
        <InlineAlert
          tone="warning"
          title="Time is short"
          className="mt-4"
          action={
            <Button asChild size="sm" variant="secondary">
              <Link href={`${base}/plan`}>See the plan</Link>
            </Button>
          }
        >
          {next.exam.shortMessage.replace(/^Time is short\.\s*/, '')}
        </InlineAlert>
      ) : null}
    </section>
  )
}

/** Why each idea is here. A fading one says so once: the ones after it only name where they live. */
function weakLines(focus: TodayData['focus']): { lead: string; mixUp: string | null }[] {
  const firstFading = focus.findIndex((idea) => idea.reason === 'fading')
  return focus.map((idea, index) => {
    if (idea.reason === 'misconception' && idea.misconception) return { lead: 'Your last miss pointed to a mix-up:', mixUp: idea.misconception }
    if (idea.reason === 'fading') return { lead: index === firstFading ? 'Of what you have learned, this is the idea most likely to slip next.' : idea.topicName, mixUp: null }
    return { lead: FOCUS_REASONS[idea.reason], mixUp: null }
  })
}

function WorthAnotherTry({ courseId, focus }: { courseId: string; focus: TodayData['focus'] }) {
  const lines = weakLines(focus)
  return (
    <section aria-labelledby="weak-heading">
      <h2 id="weak-heading" className="text-heading text-fg">
        Worth another try
      </h2>
      {focus.length === 0 ? (
        <p className="mt-4 text-body text-fg-2">Nothing yet. Ideas you miss will show up here.</p>
      ) : (
        <ul className="mt-4">
          {focus.map((idea, index) => (
            <li key={idea.conceptId} className="relative border-border py-4 first:pt-0 not-first:border-t">
              {/* The link covers the row, so the reason is part of the target without being part of its name. */}
              <Link
                data-inline-hit
                href={reviewSessionHref(courseId, { conceptId: idea.conceptId })}
                className="flex items-start justify-between gap-3 text-subheading text-fg underline-offset-[3px] after:absolute after:inset-0 hover:underline"
              >
                <span className="min-w-0 break-words">{idea.name}</span>
                <CaretRight aria-hidden="true" className="mt-[3px] size-4 shrink-0 text-fg-3" />
              </Link>
              <p className="mt-1 text-body text-fg-2">{lines[index].lead}</p>
              {lines[index].mixUp ? <p className="mt-1 text-body text-fg">{lines[index].mixUp}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Upcoming({ courseId, rows, toExam }: { courseId: string; rows: TodayData['upcoming']; toExam: boolean }) {
  if (rows.length === 0) return null
  return (
    <section aria-labelledby="upcoming-heading">
      <div className="mb-2.5 flex items-baseline justify-between gap-4">
        <h2 id="upcoming-heading" className="text-heading text-fg">
          {toExam ? 'Up to the exam' : 'The next days'}
        </h2>
        <Link href={`/courses/${courseId}/plan`} className={headingLink}>
          Whole plan
        </Link>
      </div>
      <ol className="border-t border-border-strong">
        {rows.map((row) => (
          <li
            key={row.key}
            className={cn(
              'grid grid-cols-[82px_minmax(0,1fr)_auto] gap-x-3 border-b border-border py-[9px] text-body leading-[22px] sm:grid-cols-[100px_minmax(0,1fr)_auto] sm:gap-x-5 max-[359px]:grid-cols-[minmax(0,1fr)_auto]',
              row.kind === 'exam' ? 'font-semibold text-fg' : row.kind === 'gap' ? 'text-fg-3' : 'text-fg'
            )}
          >
            <span className={cn('tabular', row.kind === 'day' && 'text-fg-2', 'max-[359px]:col-span-2')}>{row.when}</span>
            <span className="min-w-0 break-words">{row.what}</span>
            <span className="text-small leading-[22px] tabular text-fg-3">{row.minutes === null ? null : `${row.minutes} min`}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** What today's plan asks of each topic, for the end of its row. */
function todayWords(next: NextStep): Map<string, string> {
  const words = new Map<string, string>()
  const first = next.kind === 'work' && next.action ? [{ topicId: next.action.topicId, kind: next.action.itemKind }] : []
  for (const task of [...first, ...next.then]) {
    if (!task.topicId || words.has(task.topicId)) continue
    const word = task.kind === 'quiz' ? 'Quiz today' : task.kind === 'review' ? 'Review today' : task.kind === 'learn' ? 'Learn today' : null
    if (word) words.set(task.topicId, word)
  }
  return words
}

function Topics({ courseId, today }: { courseId: string; today: TodayData }) {
  const { next, topics, topicCount } = today
  const words = todayWords(next)
  return (
    <section aria-labelledby="topics-heading">
      <div className="mb-2.5 flex items-baseline justify-between gap-4">
        <h2 id="topics-heading" className="text-heading text-fg">
          Topics
        </h2>
        <Link href={`/courses/${courseId}/topics`} className={headingLink}>
          {topicCount > topics.length ? `All ${topicCount} topics` : 'All topics'}
        </Link>
      </div>
      <ul className="border-t border-border-strong">
        {topics.map((topic) => {
          const percent = masteryPercent(topic.mastery)
          return (
            <li key={topic.id} className="border-b border-border">
              <Link href={`/courses/${courseId}/topics/${topic.id}`} className="group flex min-h-10 items-center gap-4 py-[9px] pointer-coarse:min-h-11">
                <span className="min-w-0 flex-1 break-words text-body font-medium text-fg underline-offset-[3px] group-hover:underline">{topic.name}</span>
                <span aria-hidden="true" className="h-1 w-[120px] shrink-0 overflow-hidden rounded-full bg-surface-3 max-sm:w-16 max-[359px]:hidden">
                  <span
                    className={cn('block h-full rounded-full', masteryLevel(topic.mastery) === 'learning' ? 'bg-learning' : 'bg-accent')}
                    style={{ width: `${percent ?? 0}%` }}
                  />
                </span>
                <span className="w-[92px] shrink-0 text-right text-small tabular text-fg-3">
                  {words.get(topic.id) ?? (topic.due ? 'Review due' : masteryLabel(topic.mastery))}
                  {percent === null ? null : <span className="sr-only">, topic progress {percent}%</span>}
                </span>
              </Link>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** A course on a day: what to do now, what is worth another try, the days up to the exam, and the topics. */
export function TodayView({ course, today }: { course: CourseShell; today: TodayData }) {
  const base = `/courses/${course.id}`
  const building = today.generation.activeJobs > 0 || today.generation.failures.length > 0
  const newTopics = newTopicsLabel(course.setup.topics)
  const time = minutesLabel(today.dailyMinutes)

  return (
    <Page width="sheet">
      <RefreshOnFocus />
      <div className={cn(sheet.today.root, 'min-h-(--page-fill) pb-16 pt-4')}>
        <div className={cn(sheet.today.row, 'min-[1180px]:grid-rows-[auto_auto_1fr]')}>
          <div className={sheet.today.print}>
            <div className="mb-9 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h1 className="break-words text-title text-fg">{examTitle(today.exam) ?? course.name}</h1>
                {today.exam ? (
                  <p className="mt-1 text-[15px] leading-6 text-fg-2">
                    {dayLabel(today.exam.date, { long: true })}. You planned for {time} a day.
                  </p>
                ) : today.examPrompt ? (
                  <ExamDateLine courseId={course.id} className="mt-1" />
                ) : (
                  <p className="mt-1 text-[15px] leading-6 text-fg-2">Planned for {time} a day.</p>
                )}
              </div>
              <CourseMenu courseId={course.id} topicsToPrepare={today.topicsToPrepare} />
            </div>
            {newTopics ? (
              <InlineAlert
                tone="accent"
                title={newTopics}
                className="mb-9"
                action={
                  <Button asChild size="sm" variant="secondary">
                    <Link href={`${base}/topics?edit=1`}>Review new topics</Link>
                  </Button>
                }
              >
                They join your plan once you confirm them.
              </InlineAlert>
            ) : null}
          </div>
          <div className={sheet.today.print}>
            <TodayTasks courseId={course.id} next={today.next} />
          </div>

          {/* The margin comes after today's list on a phone, and starts level with it on a wide screen. */}
          <div className={cn(sheet.today.margin, 'min-[1180px]:row-span-2')}>
            <WorthAnotherTry courseId={course.id} focus={today.focus} />
          </div>

          <div className={cn(sheet.today.print, 'flex flex-col gap-10 pt-10')}>
            {building ? <BuildingContent courseId={course.id} generation={today.generation} /> : null}
            <Upcoming courseId={course.id} rows={today.upcoming} toExam={today.exam !== null} />
            <Topics courseId={course.id} today={today} />
            {course.credit ? <SampleCreditNote credit={course.credit} /> : null}
          </div>
        </div>
      </div>
    </Page>
  )
}
