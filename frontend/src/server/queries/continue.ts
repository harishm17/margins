import { prisma } from '@/lib/db/prisma'
import type { NextStep } from '@/lib/learning/next-step'
import { mostRecentActivity } from '@/features/home/recent-course'
import { courseNextStep } from './next-step'

export type ContinueAction = {
  course: { id: string; name: string }
  /** The same next step the course overview and the sidebar show (lib/learning/next-step.ts). */
  step: NextStep
}

/**
 * The course the student studied most recently: the latest of a topic last opened, a quiz
 * taken or a learning signal, across their courses. Falls back to the most recently updated
 * course when they have not studied anything yet.
 */
async function continueCourse(userId: string): Promise<{ id: string; name: string } | null> {
  const [progress, attempt, signal] = await Promise.all([
    prisma.topicProgress.findFirst({
      where: { userId, lastAccessedAt: { not: null }, topic: { project: { userId } } },
      orderBy: { lastAccessedAt: 'desc' },
      select: { lastAccessedAt: true, topic: { select: { projectId: true } } },
    }),
    prisma.quizAttempt.findFirst({
      where: { userId, topic: { project: { userId } } },
      orderBy: { takenAt: 'desc' },
      select: { takenAt: true, topic: { select: { projectId: true } } },
    }),
    prisma.learningSignal.findFirst({
      where: { userId, project: { userId } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, projectId: true },
    }),
  ])

  const recentId = mostRecentActivity([
    { courseId: progress?.topic.projectId ?? '', at: progress?.lastAccessedAt },
    { courseId: attempt?.topic.projectId ?? '', at: attempt?.takenAt },
    { courseId: signal?.projectId ?? '', at: signal?.createdAt },
  ])

  if (recentId) {
    const course = await prisma.project.findFirst({ where: { id: recentId, userId }, select: { id: true, name: true } })
    if (course) return course
  }
  return prisma.project.findFirst({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, name: true },
  })
}

/**
 * The next step of the course the student worked on most recently: the first thing to do today in
 * its plan, or the reviews that are due, or the setup step. Null when the user has no courses.
 */
export async function continueAction(userId: string, timeZone: string): Promise<ContinueAction | null> {
  const course = await continueCourse(userId)
  if (!course) return null
  const next = await courseNextStep(userId, course.id, timeZone)
  return next ? { course, step: next.step } : null
}

/**
 * Whether this account has studied anything yet: opened a topic, taken a quiz or left a learning
 * signal (the same three things that decide which course "Up next" follows). Home greets an
 * account that has not as a new student, not as one coming back.
 */
export async function hasStudied(userId: string): Promise<boolean> {
  const [progress, attempt, signal] = await Promise.all([
    prisma.topicProgress.findFirst({ where: { userId, lastAccessedAt: { not: null }, topic: { project: { userId } } }, select: { id: true } }),
    prisma.quizAttempt.findFirst({ where: { userId, topic: { project: { userId } } }, select: { id: true } }),
    prisma.learningSignal.findFirst({ where: { userId, project: { userId } }, select: { id: true } }),
  ])
  return Boolean(progress || attempt || signal)
}
