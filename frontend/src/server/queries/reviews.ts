import { applyPendingQuizResults } from '@/lib/learning/quiz-submissions'
import { prisma } from '@/lib/db/prisma'
import { topicStandings } from '@/lib/learning/topic-standing'
import { dueBoundary } from '@/lib/learning/next-step'

/** A topic whose review is due by the end of the student's today. */
export type DueReview = { topicId: string; courseId: string; dueAt: string; mastery: number }

/** The topics due for review across the user's courses, most overdue first. */
export async function dueReviews(userId: string, timeZone: string): Promise<DueReview[]> {
  await applyPendingQuizResults(userId)
  const now = new Date()
  const boundary = dueBoundary(now, timeZone).getTime()
  // Which topics have a schedule at all is the stored row's; when each is due and its mastery are the figures
  // every screen shows (topic-standing.ts).
  const rows = await prisma.reviewSchedule.findMany({
    where: { userId, project: { userId }, topic: { userConfirmed: true } },
    // Course by course, each in course order: topics due at one moment (a blank exam marks them all) keep it.
    orderBy: [{ project: { createdAt: 'asc' } }, { topic: { orderIndex: 'asc' } }],
    select: { topicId: true, projectId: true },
  })
  const standings = await topicStandings(userId, rows.map((row) => row.topicId), now)
  return rows
    .flatMap((row) => {
      const standing = standings.get(row.topicId)
      return standing?.dueAt && standing.dueAt.getTime() < boundary ? [{ row, dueAt: standing.dueAt, mastery: standing.mastery }] : []
    })
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
    .map(({ row, dueAt, mastery }) => ({ topicId: row.topicId, courseId: row.projectId, dueAt: dueAt.toISOString(), mastery: mastery ?? 0 }))
}
