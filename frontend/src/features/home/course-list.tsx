import Link from 'next/link'
import { CaretRight } from '@phosphor-icons/react/dist/ssr'
import type { CourseListItem } from '@/server/queries/courses'
import { newTopicsLabel } from '@/lib/course-setup'
import { pluralize } from '@/lib/format'
import { reviewTiming } from '@/features/course/summary'
import { activeStatusLine } from './status-line'

/** One course, as a row: its name, where it stands ("1 of 5 topics strong", or the setup step it is on) and what is due or when the next review is. */
function CourseRow({ course, due, now, timeZone = 'UTC' }: { course: CourseListItem; due: number; now: number; timeZone?: string }) {
  const status = course.setup.mode === 'setup' ? course.setup.label : activeStatusLine(course.levels)
  const newTopics = newTopicsLabel(course.setup.topics)
  const timing = course.setup.mode === 'active' ? reviewTiming(course.nextDueAt, now, timeZone) : null
  return (
    <li className="border-b border-border">
      <Link href={`/courses/${course.id}`} className="group flex min-h-14 items-center gap-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-x-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h3 className="break-words text-subheading text-fg underline-offset-[3px] group-hover:underline">{course.name}</h3>
            <p className="text-small text-fg-2">{status}</p>
            {newTopics ? <p className="text-small text-accent-soft-fg">{newTopics}</p> : null}
          </div>
          {due > 0 ? (
            <p className="shrink-0 text-small tabular text-warning-soft-fg">{pluralize(due, 'topic')} due for review</p>
          ) : timing ? (
            <p className="shrink-0 text-small tabular text-fg-2">{timing.text}</p>
          ) : null}
        </div>
        <CaretRight aria-hidden="true" className="size-4 shrink-0 text-fg-3" />
      </Link>
    </li>
  )
}

/**
 * Courses being studied come first, most recently touched first (the list arrives in that order); a course still
 * in setup has nothing to study yet, so it goes after them, in the same order.
 */
export function orderCourses<T extends { setup: { mode: string } }>(courses: readonly T[]): T[] {
  return [...courses.filter((course) => course.setup.mode !== 'setup'), ...courses.filter((course) => course.setup.mode === 'setup')]
}

export function CourseList({ courses, due, now, timeZone }: { courses: CourseListItem[]; /** Topics due for review, by course id. */ due: ReadonlyMap<string, number>; now: number; timeZone?: string }) {
  return (
    <section aria-labelledby="courses-heading">
      <h2 id="courses-heading" className="text-heading text-fg">
        Courses
      </h2>
      <ul className="mt-3 border-t border-border-strong">
        {orderCourses(courses).map((course) => (
          <CourseRow key={course.id} course={course} due={due.get(course.id) ?? 0} now={now} timeZone={timeZone} />
        ))}
      </ul>
    </section>
  )
}
