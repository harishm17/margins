import { addDays, daysBetween, type Plan, type PlanDay, type PlanItem, type PlanItemKind } from './plan'
import { dayLabel } from './plan-copy'

/** A row of the short plan on Today: one day, or the days between that are summed up in one line. */
export type UpcomingRow = { key: string; when: string; what: string; minutes: number | null; kind: 'day' | 'gap' | 'exam' }

/** Days after today that get a row of their own. */
const NEAR_DAYS = 3

/** "Learn Hash tables" without its first word: the plan's titles for one topic always start with what to do. */
const topicOf = (item: PlanItem) => item.title.replace(/^(Learn|Quiz on|Review) /, '')

const joined = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

/** "learn Hash tables and Heaps", or "review 5 topics": past two names, a row says how many. */
const taskWords: Partial<Record<PlanItemKind, string>> = { learn: 'learn', quiz: 'quiz on', review: 'review' }

/** Everything on one day in a line: "Learn Hash tables, quiz on Heaps, review Sorting and Graphs". */
export function dayTasks(day: PlanDay): string {
  const parts: string[] = []
  for (const kind of ['learn', 'quiz', 'review'] as const) {
    const names = [...new Set(day.items.filter((item) => item.kind === kind).map(topicOf))]
    if (names.length > 0) parts.push(`${taskWords[kind]} ${names.length > 2 ? `${names.length} topics` : joined(names)}`)
  }
  if (day.items.some((item) => item.kind === 'mixed')) parts.push('mixed practice')
  if (day.items.some((item) => item.kind === 'unit_mock')) parts.push('a unit mock exam')
  if (day.items.some((item) => item.kind === 'full_mock')) parts.push('a full mock exam')
  if (parts.length === 0) return 'Nothing planned'
  const line = parts.join(', ')
  return line.charAt(0).toUpperCase() + line.slice(1)
}

/** What a run of days holds, in kinds: "New topics, quizzes, reviews and 2 full mock exams". */
function runTasks(days: PlanDay[]): string {
  const items = days.flatMap((day) => day.items)
  const has = (kind: PlanItemKind) => items.some((item) => item.kind === kind)
  const mocks = items.filter((item) => item.kind === 'full_mock').length
  const parts = [
    has('learn') ? 'new topics' : null,
    has('quiz') ? 'quizzes' : null,
    has('review') ? 'spaced reviews' : null,
    has('mixed') ? 'mixed practice' : null,
    has('unit_mock') ? 'unit mock exams' : null,
    mocks > 0 ? (mocks === 1 ? 'a full mock exam' : `${mocks} full mock exams`) : null,
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return 'Nothing planned'
  const line = joined(parts)
  return line.charAt(0).toUpperCase() + line.slice(1)
}

const dayRow = (day: PlanDay): UpcomingRow => ({
  key: day.date,
  when: dayLabel(day.date),
  what: day.isExamDay ? 'Exam day' : dayTasks(day),
  minutes: day.isExamDay || day.minutes === 0 ? null : day.minutes,
  kind: day.isExamDay ? 'exam' : 'day',
})

/**
 * The plan after today in a few rows: the next three days, one row for the days between, the day before the exam and the
 * exam. Without an exam date it is the next three days, or nothing when they are all empty.
 */
export function upcomingRows(plan: Plan): UpcomingRow[] {
  if (plan.status !== 'ready') return []
  const later = plan.days.filter((day) => daysBetween(plan.today, day.date) > 0)
  const near = later.slice(0, NEAR_DAYS)
  if (plan.mode !== 'exam' || !plan.examDate) return near.some((day) => day.items.length > 0) ? near.map(dayRow) : []

  const last = later.filter((day) => day.isExamDay || day.date === addDays(plan.examDate as string, -1))
  const shown = new Set([...near, ...last].map((day) => day.date))
  const between = later.filter((day) => !shown.has(day.date) && day.date < (plan.examDate as string))
  const gap: UpcomingRow[] =
    between.length === 0
      ? []
      : between.length === 1
        ? [dayRow(between[0])]
        : [{ key: 'gap', when: `${between.length} days`, what: runTasks(between), minutes: null, kind: 'gap' }]
  return [...near.map(dayRow), ...gap, ...last.filter((day) => !near.includes(day)).map(dayRow)]
}
