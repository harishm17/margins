import type { Prisma } from '@prisma/client'

/**
 * Locks the topics of a course until the transaction ends, in id order. The first statement of every transaction that writes
 * more than one topic, before it reads the order it is about to change; one that locks files as well locks those first. The AI
 * service follows the same order (course_planner.py, exam_relevance.py, material_replace.py), so two such writes wait for each
 * other instead of deadlocking, and a plan that has been paid for is never the one Postgres ends.
 */
export async function lockCourseTopics(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, projectId: string): Promise<void> {
  await tx.$executeRaw`SELECT id FROM topics WHERE project_id = ${projectId} ORDER BY id FOR NO KEY UPDATE`
}
