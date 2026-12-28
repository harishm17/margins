import Link from 'next/link'
import { ArrowRight, CalendarCheck, CaretDown, CaretRight, Check, Gear } from '@phosphor-icons/react/dist/ssr'
import { Page, PageIntro } from '@/components/shell/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { InlineAlert } from '@/components/ui/inline-alert'
import { weekStart, type Plan, type PlanDay } from '@/lib/learning/plan'
import { groupEmptyRuns } from './empty-runs'
import {
  dayLabel,
  daySummary,
  describePlanItem,
  reviewsNotScheduledText,
  tooLongText,
  weekLabel,
  type DescribeContext,
  type DescribedPlanItem,
} from '@/lib/learning/plan-copy'
import { minutesLabel } from '@/lib/learning/plan-settings'
import { shortTime, startLabel } from '@/lib/learning/task-time'
import { overlayPlanItem, type ActivityOverlay } from '@/features/topic/step-activity'
import { cn } from '@/lib/utils'
import { pluralize } from '@/lib/format'

/**
 * How much of the plan is open. Today and the two days after it show their items. Every later day is
 * one line that opens. The weeks between the first two and the last two before an exam fold into one
 * line each, so a plan for a distant exam is a short page rather than a long one. Nothing is hidden
 * for good: every line opens, and the plan itself is unchanged.
 */
export const OPEN_DAYS = 3
const FIRST_WEEKS_SHOWN = 2
const LAST_WEEKS_SHOWN = 2

type Week = { start: string; days: PlanDay[] }

/** Days grouped into weeks that start on Monday. */
export function groupWeeks(days: PlanDay[]): Week[] {
  const weeks: Week[] = []
  for (const day of days) {
    const start = weekStart(day.date)
    const last = weeks[weeks.length - 1]
    if (last && last.start === start) last.days.push(day)
    else weeks.push({ start, days: [day] })
  }
  return weeks
}

const toContext = (unitTitles: Record<string, string>, dailyMinutes: number): DescribeContext => ({ unitTitles, dailyMinutes })

function ItemRow({ item, next }: { item: DescribedPlanItem; /** The first task still to do today: the one with a button. Every other row is opened by its whole row, marked with a caret. */ next: boolean }) {
  const main = next && !item.done
  const label = startLabel(item.kind, item.etaLabel)
  return (
    <li className={cn('relative flex min-h-11 gap-4 py-2.5', main ? 'max-sm:flex-col max-sm:gap-3' : 'items-start')}>
      <div className="min-w-0 flex-1">
        {/* The whole row opens it (the link stretches over the row), so every row can be opened, not only today's. */}
        <Link
          data-inline-hit
          href={item.href}
          className={cn(
            'inline-flex items-center gap-2 rounded-chip text-[15px] font-medium leading-[22px] underline-offset-[3px] after:absolute after:inset-0 hover:underline',
            item.done ? 'text-fg-2' : 'text-fg'
          )}
        >
          {item.title}
        </Link>
        {!item.done ? (
          <p className="text-small text-fg-2">
            {item.reason}
            {item.partLabel ? ` ${item.partLabel}.` : null}
          </p>
        ) : null}
        {item.overBudgetLabel && !item.done ? (
          <Badge tone="warning" className="mt-1">
            {item.overBudgetLabel}
          </Badge>
        ) : null}
      </div>
      {main ? (
        <Button asChild size="lg" variant="primary" className="relative z-10 shrink-0 self-start px-4 max-sm:w-full">
          <Link href={item.href} aria-label={`${label}: ${item.title}`}>
            {label}
          </Link>
        </Button>
      ) : item.done ? (
        <span className="flex shrink-0 items-center gap-2 text-small leading-[22px] text-fg-3">
          <Check role="img" aria-label="Done" weight="bold" className="size-4 text-accent" />
          <span aria-hidden="true">Done</span>
        </span>
      ) : (
        <span className="flex shrink-0 items-center gap-3 text-small leading-[22px] tabular text-fg-3">
          {shortTime(item.etaLabel)}
          <CaretRight aria-hidden="true" className="size-4" />
        </span>
      )}
    </li>
  )
}

function DayBadges({ day, collapsed = false }: { day: PlanDay; collapsed?: boolean }) {
  return (
    <>
      {day.isToday ? <Badge tone="accent">Today</Badge> : null}
      {day.isExamDay ? <Badge tone="warning">Exam day</Badge> : null}
      {day.isFinalReview && !day.isExamDay ? <Badge tone="neutral">Final review</Badge> : null}
      {/* A closed day line hides its rows, so the longer-than-usual mock shows on the line itself. */}
      {collapsed && day.items.some((item) => item.overBudget && !item.done) ? <Badge tone="warning">Longer than usual</Badge> : null}
    </>
  )
}

function dayMinutesLine(day: PlanDay): string | null {
  if (day.minutes + day.doneMinutes === 0) return null
  if (day.isToday && day.doneMinutes > 0) return day.minutes === 0 ? `${day.doneMinutes} min done: today's plan is complete` : `${day.doneMinutes} min done, ${day.minutes} to go`
  return `About ${day.minutes + day.doneMinutes} min`
}

function ItemList({ items, today }: { items: DescribedPlanItem[]; today: boolean }) {
  return (
    <ul className="min-w-0 divide-y divide-border">
      {items.map((item) => (
        <ItemRow key={item.id} item={item} next={today && item.id === items.find((candidate) => !candidate.done)?.id} />
      ))}
    </ul>
  )
}

/** A day with its items showing: today, and the next two days. */
function DayCard({ day, items, rest }: { day: PlanDay; items: DescribedPlanItem[]; rest: string }) {
  const headingId = `day-${day.date}`
  const minutes = dayMinutesLine(day)
  return (
    <li
      aria-labelledby={headingId}
      aria-current={day.isToday ? 'date' : undefined}
      className={cn(
        'py-4 sm:grid sm:grid-cols-[132px_minmax(0,1fr)] sm:gap-x-5',
        // Today has the page's one heavy rule, as it does on Today; the days after it are divided by light ones.
        day.isToday ? 'border-t-2 border-fg' : 'border-t border-border'
      )}
    >
      <div className="mb-1 sm:mb-0 sm:pt-2.5">
        <h3 id={headingId} className="text-body-strong text-fg">
          {dayLabel(day.date)}
        </h3>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <DayBadges day={day} />
        </div>
        {minutes ? <p className="mt-1 text-caption font-normal tabular text-fg-3">{minutes}</p> : null}
      </div>
      {items.length > 0 ? (
        <ItemList items={items} today={day.isToday} />
      ) : (
        <p className="py-2.5 text-small text-fg-2">{rest}</p>
      )}
    </li>
  )
}

/** A later day: one line (the date, what is on it, the time) that opens to its items. */
function DayLine({ day, items, rest }: { day: PlanDay; items: DescribedPlanItem[]; rest: string }) {
  const headingId = `day-${day.date}`
  if (items.length === 0) {
    return (
      <li aria-labelledby={headingId} className="flex min-h-11 flex-wrap items-center gap-x-5 gap-y-0.5 border-t border-border py-2">
        <h3 id={headingId} className="w-[132px] shrink-0 text-body-strong text-fg-2">
          {dayLabel(day.date)}
        </h3>
        <span className="text-small text-fg-2">{rest}</span>
      </li>
    )
  }
  const minutes = day.minutes + day.doneMinutes
  return (
    <li aria-labelledby={headingId} className="border-t border-border">
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-5 gap-y-0.5 py-2 sm:flex-nowrap [&::-webkit-details-marker]:hidden">
          <h3 id={headingId} className="w-[132px] shrink-0 text-body-strong text-fg">
            {dayLabel(day.date)}
          </h3>
          <span className="flex shrink-0 items-center gap-1.5 max-sm:ml-auto sm:order-last">
            <DayBadges day={day} collapsed />
            <span className="tabular text-caption font-normal text-fg-3 max-sm:text-small">{minutes} min</span>
            <CaretDown aria-hidden="true" className="size-4 text-fg-3 transition-transform duration-180 group-open:rotate-180" />
          </span>
          <span className="min-w-0 flex-1 break-words text-small text-fg-2 underline-offset-[3px] group-hover:underline max-sm:order-last max-sm:basis-full">
            {daySummary(items.map((item) => item.title))}
          </span>
        </summary>
        <div className="border-t border-border pb-2 sm:pl-[152px]">
          <ItemList items={items} today={false} />
        </div>
      </details>
    </li>
  )
}

/** What an empty day says. With an exam date it is a real rest day; without one the plan only reaches as far as the topics do. */
const restText = (plan: Pick<Plan, 'mode'>) =>
  plan.mode === 'exam' ? 'Nothing planned. A good day to rest.' : 'Nothing planned yet.'

type WeekProps = {
  describe: (day: PlanDay) => DescribedPlanItem[]
  open: ReadonlySet<string>
  rest: string
  /** The plan's mode and where the exam date is changed, for the one row that stands for a stretch of empty days. */
  mode: Plan['mode']
  settingsHref: string
}

/**
 * Days with nothing planned that follow each other are one row: "Nov 8 - Nov 14: nothing planned yet", with the one action
 * that fills them (a rolling plan: set an exam date), and "Show every day" for anyone who wants the days one by one.
 */
function EmptyRun({ days, rest, mode, settingsHref }: { days: PlanDay[]; rest: string; mode: Plan['mode']; settingsHref: string }) {
  const first = days[0].date
  const last = days[days.length - 1].date
  return (
    <li aria-label={`${dayLabel(first)} to ${dayLabel(last)}: nothing planned`} className="border-t border-border">
      <div className="flex min-h-11 flex-wrap items-center gap-x-5 gap-y-1 pt-2">
        <p className="min-w-0 flex-1 text-small text-fg-2">
          <span className="font-medium text-fg-2">
            {dayLabel(first)} - {dayLabel(last)}:
          </span>{' '}
          {mode === 'exam' ? 'nothing planned. Good days to rest.' : 'nothing planned yet.'}
        </p>
        {mode === 'rolling' ? (
          <Link
            href={settingsHref}
            className="inline-flex min-h-6 items-center rounded-chip text-small text-accent hover:underline pointer-coarse:min-h-11"
          >
            Set an exam date
          </Link>
        ) : null}
      </div>
      <details className="group">
        <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-caption text-fg-3 hover:text-fg max-sm:text-small pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
          Show every day
          <CaretDown aria-hidden="true" className="size-3.5 transition-transform duration-180 group-open:rotate-180" />
        </summary>
        <ol className="flex flex-col gap-2 pb-3">
          {days.map((day) => (
            <li key={day.date} className="flex flex-wrap items-center gap-x-5 text-small text-fg-2">
              <span className="w-[132px] shrink-0 font-medium">{dayLabel(day.date)}</span>
              <span>{rest}</span>
            </li>
          ))}
        </ol>
      </details>
    </li>
  )
}

function WeekDays({ week, describe, open, rest, mode, settingsHref }: WeekProps & { week: Week }) {
  // Today and the next two days show their items; every other day is a line; a stretch of empty days is one row.
  const rows = groupEmptyRuns(week.days, (day) => !open.has(day.date) && describe(day).length === 0)
  return (
    <ol className="border-b border-border">
      {rows.map((row) => {
        if (row.kind === 'empty') {
          return <EmptyRun key={row.days[0].date} days={row.days} rest={rest} mode={mode} settingsHref={settingsHref} />
        }
        const { day } = row
        const items = describe(day)
        return open.has(day.date) ? (
          <DayCard key={day.date} day={day} items={items} rest={rest} />
        ) : (
          <DayLine key={day.date} day={day} items={items} rest={rest} />
        )
      })}
    </ol>
  )
}

function WeekSection({ week, current, describe, open, rest, mode, settingsHref }: WeekProps & { week: Week; current: boolean }) {
  const headingId = `week-${week.start}`
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-3 text-heading text-fg">
        {current ? 'This week' : weekLabel(week.start)}
        {current ? <span className="ml-2 text-small font-normal text-fg-3">{weekLabel(week.start)}</span> : null}
      </h2>
      {week.days.every((day) => day.items.length === 0 && !day.isToday) ? (
        <p className="border-y border-border py-3 text-small text-fg-2">
          {rest === restText({ mode: 'exam' }) ? 'Nothing planned this week. A good time to rest or catch up.' : 'Nothing planned yet. Set an exam date to fill these days.'}
        </p>
      ) : (
        <WeekDays week={week} describe={describe} open={open} rest={rest} mode={mode} settingsHref={settingsHref} />
      )}
    </section>
  )
}

/** A week in the middle of a long plan: one line with what it holds, opening to its days. */
function FoldedWeek({ week, describe, open, rest, mode, settingsHref }: WeekProps & { week: Week }) {
  const items = week.days.flatMap((day) => day.items)
  const count = items.length
  const minutes = week.days.reduce((sum, day) => sum + day.minutes + day.doneMinutes, 0)
  return (
    <li className="border-b border-border">
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-0.5 py-2 [&::-webkit-details-marker]:hidden">
          <h2 className="min-w-0 flex-1 text-body-strong text-fg underline-offset-[3px] group-hover:underline">{weekLabel(week.start)}</h2>
          <span className="flex shrink-0 items-center gap-2 text-small text-fg-2">
            {count === 0 ? (rest === restText({ mode: 'exam' }) ? 'Nothing planned' : 'Nothing planned yet') : `${pluralize(count, 'item')}, about ${minutesLabel(minutes)}`}
            <CaretDown aria-hidden="true" className="size-4 text-fg-3 transition-transform duration-180 group-open:rotate-180" />
          </span>
        </summary>
        <div className="pb-4 pl-4">
          <WeekDays week={week} describe={describe} open={open} rest={rest} mode={mode} settingsHref={settingsHref} />
        </div>
      </details>
    </li>
  )
}

function summaryLine(plan: Plan): string {
  const minutes = `${minutesLabel(plan.dailyMinutes)} a day`
  if (plan.mode === 'exam' && plan.daysToExam !== null) {
    const when =
      plan.daysToExam === 0
        ? 'Your exam is today'
        : plan.daysToExam === 1
          ? 'Your exam is tomorrow'
          : `Your exam is in ${plan.daysToExam} days`
    return `${when}, ${dayLabel(plan.examDate as string, { long: true })}. Planned for ${minutes}.`
  }
  return `A rolling 14-day plan until you set an exam date, planned for ${minutes}.`
}

/** The study plan: a week by week list of what to do each day, today highlighted. */
export function PlanView({
  courseId,
  plan,
  unitTitles = {},
  conceptTopicIds,
  activities = {},
  quickPass,
}: {
  courseId: string
  plan: Plan
  /** The quick-pass choice (spec 18.8). It sits with the "Time is short" alert and the "Not scheduled" chips it answers. */
  quickPass?: React.ReactNode
  /** Each topic's next activity: today's learn and quiz rows are worded by it, the same as Home and the overview. */
  activities?: Record<string, ActivityOverlay>
  /** The topics that have concepts: a review of another topic opens the quiz-based review. */
  conceptTopicIds?: ReadonlySet<string>
  /** Unit names by id, so a learn row can say which unit it is in. */
  unitTitles?: Record<string, string>
}) {
  const base = `/courses/${courseId}`
  const context = { ...toContext(unitTitles, plan.dailyMinutes), conceptTopicIds }
  const describe = (day: PlanDay) =>
    day.items.map((item) => {
      const described = describePlanItem(item, courseId, context)
      return day.isToday && item.topicId ? overlayPlanItem(described, activities[item.topicId]) : described
    })
  const settings = (
    <Button asChild variant="secondary" icon={<Gear />}>
      <Link href={`${base}/settings`}>Exam date and time</Link>
    </Button>
  )

  if (plan.status === 'no_topics') {
    return (
      <Page width="wide">
        <PageIntro title="Plan" description="What to study each day." />
        <EmptyState
          icon={<CalendarCheck />}
          title="Your plan starts with your topics"
          action={
            <Button asChild variant="primary">
              <Link href={`${base}/topics`}>Go to topics</Link>
            </Button>
          }
        >
          Add your materials and confirm the topics, then Margins plans your days.
        </EmptyState>
      </Page>
    )
  }

  if (plan.status === 'exam_passed') {
    return (
      <Page width="wide">
        <PageIntro title="Plan" description="What to study each day." actions={settings} />
        <InlineAlert
          tone="neutral"
          title="Your exam date has passed"
          action={
            <Button asChild size="sm" variant="primary">
              <Link href={`${base}/settings`}>Change the date</Link>
            </Button>
          }
        >
          Set a new date to plan your days again.
        </InlineAlert>
      </Page>
    )
  }

  const rest = restText(plan)
  const weeks = groupWeeks(plan.days)
  const thisWeek = weekStart(plan.today)
  const lastShown = plan.mode === 'exam' ? LAST_WEEKS_SHOWN : 0
  const firstCount = Math.min(FIRST_WEEKS_SHOWN, weeks.length)
  const head = weeks.slice(0, firstCount)
  const tailStart = Math.max(firstCount, weeks.length - lastShown)
  const middle = weeks.slice(firstCount, tailStart)
  const tail = weeks.slice(tailStart)
  const open = new Set(plan.days.slice(0, OPEN_DAYS).map((day) => day.date))
  const anyItems = plan.days.some((day) => day.items.length > 0)
  const notScheduled = plan.notScheduled
  const tooLong = plan.tooLongForDay
  const topicChips = (topics: { id: string; name: string }[]) => (
    <ul className="mt-2 flex flex-wrap gap-1.5">
      {topics.map((topic) => (
        <li key={topic.id}>
          <Link
            href={`${base}/topics/${topic.id}`}
            className="inline-flex min-h-7 items-center rounded-chip bg-surface-2 px-2 text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11"
          >
            {topic.name}
          </Link>
        </li>
      ))}
    </ul>
  )

  return (
    <Page width="wide">
      <PageIntro title="Plan" description={summaryLine(plan)} actions={settings} />

      <div className="flex flex-col gap-4">
        {plan.short && plan.shortMessage ? (
          <InlineAlert tone="warning" title="Time is short">
            {plan.shortMessage.replace(/^Time is short\.\s*/, '')}
          </InlineAlert>
        ) : null}
        {plan.unitMocksSkipped && !plan.short ? (
          <InlineAlert tone="neutral">
            The mock exams after each unit are left out so every topic fits before your exam.
          </InlineAlert>
        ) : null}
        {plan.mockNote && !(plan.short && plan.fullMocksReduced) ? <InlineAlert tone="neutral">{plan.mockNote}</InlineAlert> : null}
        {notScheduled ? (
          <section aria-labelledby="not-scheduled-heading" className="border-t border-border-strong pt-4">
            <h2 id="not-scheduled-heading" className="text-body-strong text-fg">
              Not scheduled: {pluralize(notScheduled.topics.length, 'topic')}
            </h2>
            <p className="mt-1 text-small text-fg-2">
              {notScheduled.reason === 'short'
                ? 'There is not enough time before your exam for these. Add study time or move the date to fit them in.'
                : 'These come after the days shown here.'}
            </p>
            {topicChips(notScheduled.topics)}
          </section>
        ) : null}
        {quickPass}
        {tooLong ? (
          <section aria-labelledby="too-long-heading" className="border-t border-border-strong pt-4">
            <h2 id="too-long-heading" className="text-body-strong text-fg">
              Longer than your daily time: {pluralize(tooLong.topics.length, 'topic')}
            </h2>
            <p className="mt-1 text-small text-fg-2">{tooLongText(plan.dailyMinutes, tooLong.topics.length)}</p>
            {topicChips(tooLong.topics)}
            {tooLong.dependents.length > 0 ? (
              <>
                <p className="mt-3 text-small text-fg-2">{tooLong.topics.length === 1 ? 'Waiting on it:' : 'Waiting on them:'}</p>
                {topicChips(tooLong.dependents)}
              </>
            ) : null}
          </section>
        ) : null}
        {plan.reviewsNotScheduled ? (
          <InlineAlert tone="neutral">{reviewsNotScheduledText(plan.reviewsNotScheduled)}</InlineAlert>
        ) : null}
      </div>

      {!anyItems ? (
        <EmptyState
          icon={<CalendarCheck />}
          title="You're all caught up"
          action={
            <Button asChild variant="primary" icon={<ArrowRight />}>
              <Link href={`${base}/exams/new`}>New mock exam</Link>
            </Button>
          }
        >
          Nothing is due. A mock exam is a good way to find what to look at next.
        </EmptyState>
      ) : (
        <div className="mt-6 flex flex-col gap-10">
          {head.map((week) => (
            <WeekSection key={week.start} week={week} current={week.start === thisWeek} describe={describe} open={open} rest={rest} mode={plan.mode} settingsHref={`${base}/settings`} />
          ))}
          {middle.length > 0 ? (
            <section aria-labelledby="later-weeks-heading">
              <h2 id="later-weeks-heading" className="mb-3 text-heading text-fg">
                Later weeks <span className="text-small font-normal text-fg-3">({pluralize(middle.length, 'week')})</span>
              </h2>
              <ul className="border-t border-border-strong">
                {middle.map((week) => (
                  <FoldedWeek key={week.start} week={week} describe={describe} open={open} rest={rest} mode={plan.mode} settingsHref={`${base}/settings`} />
                ))}
              </ul>
            </section>
          ) : null}
          {tail.map((week) => (
            <WeekSection key={week.start} week={week} current={false} describe={describe} open={open} rest={rest} mode={plan.mode} settingsHref={`${base}/settings`} />
          ))}
        </div>
      )}
    </Page>
  )
}
