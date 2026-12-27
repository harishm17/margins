import type { Metadata } from 'next'
import Link from 'next/link'
import { Plus } from '@phosphor-icons/react/dist/ssr'
import { Page, PageIntro } from '@/components/shell/page'
import { Button } from '@/components/ui/button'
import { CourseList } from '@/features/home/course-list'
import { FirstTask } from '@/features/learning/first-task'
import { ShortSessionCard } from '@/features/home/short-session-card'
import { Greeting } from '@/features/home/greeting'
import { Welcome } from '@/features/home/welcome'
import { homeIntro } from '@/lib/format'
import { creditLine, sampleOffer } from '@/lib/sample-course/bundle'
import { SHORT_SESSION_LOCKED_TEXT, hasFirstQuizOrRecall, shortSessionOffer } from '@/lib/learning/short-session-server'
import { continueAction, hasStudied } from '@/server/queries/continue'
import { listCourses } from '@/server/queries/courses'
import { dueReviews } from '@/server/queries/reviews'
import { requireUser } from '@/server/session'
import { HomeSkeleton } from '@/features/shell/page-skeletons'
import { getTimeZoneState } from '@/server/timezone'

export const metadata: Metadata = { title: 'Home' }

export default async function HomePage() {
  const user = await requireUser()
  const { timeZone, known } = await getTimeZoneState()
  if (!known) return <HomeSkeleton />
  const [courses, due, next, studied] = await Promise.all([
    listCourses(user.id),
    dueReviews(user.id, timeZone),
    continueAction(user.id, timeZone),
    hasStudied(user.id),
  ])
  // An account that has not studied yet is a new student, not one coming back.
  const firstVisit = !studied
  // eslint-disable-next-line react-hooks/purity -- a server component: one timestamp per request
  const now = Date.now()

  const dueByCourse = new Map<string, number>()
  for (const { courseId } of due) dueByCourse.set(courseId, (dueByCourse.get(courseId) ?? 0) + 1)

  // Quick practice for the course in "Up next" (spec 18.8). An extra: if it cannot be worked out Home still shows.
  // Not before the student has a first quiz or recall: there is nothing to go over yet, so Home says what opens it.
  // With a review due it would be a second door to the same work.
  const unlocked = next ? await hasFirstQuizOrRecall(user.id, next.course.id).catch(() => false) : false
  const short = next && unlocked && due.length === 0 ? await shortSessionOffer(user.id, next.course.id, timeZone).catch(() => null) : null

  if (courses.length === 0) {
    const sample = await sampleOffer()
    return <Welcome sampleCredit={sample ? creditLine(sample.credit) : null} />
  }

  return (
    <Page width="focus">
      <PageIntro
        title={<Greeting name={user.name} firstVisit={firstVisit} />}
        description={homeIntro(firstVisit)}
        actions={
          <Button asChild variant="secondary" icon={<Plus />}>
            <Link href="/courses/new">New course</Link>
          </Button>
        }
      />
      <div className="flex flex-col gap-10">
        {next ? (
          // The same next step the course's own Today shows (lib/learning/next-step.ts), so the two never disagree.
          <section aria-label="Up next">
            <FirstTask next={next.step} course={next.course} />
          </section>
        ) : null}
        <CourseList courses={courses} due={dueByCourse} now={now} timeZone={timeZone} />
        {next && short ? <ShortSessionCard courseId={next.course.id} plan={short.plan} /> : null}
        {next && !unlocked ? (
          <p className="text-small text-fg-2" data-testid="short-session-locked">
            {SHORT_SESSION_LOCKED_TEXT}
          </p>
        ) : null}
      </div>
    </Page>
  )
}
