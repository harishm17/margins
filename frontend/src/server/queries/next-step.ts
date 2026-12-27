import { nextStepForCourse, type NextStep } from '@/lib/learning/next-step'
import { applyPendingQuizResults } from '@/lib/learning/quiz-submissions'
import { conceptTopicsOf, dueTopicsOf } from './due-topics'
import { getPlanData, type PlanData } from './plan'
import { withTopicActivity } from './topic-activity'

/** The next step of a course whose plan is already read, worded by its topics' next activities (spec §8.1). */
export async function nextStepOfPlan(userId: string, data: PlanData, now: Date): Promise<NextStep> {
  const { course, plan, timeZone } = data
  const step = nextStepForCourse({
    courseId: course.id,
    setup: course.setup,
    plan,
    due: dueTopicsOf(course.topics, now, timeZone),
    now,
    timeZone,
    conceptTopicIds: conceptTopicsOf(course.topics),
  })
  return withTopicActivity(userId, course.id, step, course.topics, course.setup.topics.listConfirmed)
}

/**
 * The next step of one course, for Home, the end of a task and the next-actions API. Today reads its plan itself and
 * calls `nextStepOfPlan`, so every screen gets its answer from the same place. Null when the course is not theirs.
 */
export async function courseNextStep(userId: string, courseId: string, timeZone: string): Promise<{ step: NextStep; data: PlanData } | null> {
  await applyPendingQuizResults(userId)
  const now = new Date()
  const data = await getPlanData(userId, courseId, timeZone, now)
  return data ? { step: await nextStepOfPlan(userId, data, now), data } : null
}
