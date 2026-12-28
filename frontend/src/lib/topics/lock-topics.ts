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

/** The same for a write that deletes or reorders units: the topics first (deleting a unit writes them), then the units. */
export async function lockCourseUnits(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, projectId: string): Promise<void> {
  await lockCourseTopics(tx, projectId)
  await tx.$executeRaw`SELECT id FROM units WHERE project_id = ${projectId} ORDER BY id FOR NO KEY UPDATE`
}

/**
 * For deleting whole courses, whose cascade takes the rows in no set order: everything another write of a course locks, in the
 * order those writes use. Job rows come before the files, because a job that finishes marks itself done and then, in the same
 * transaction, removes the files it replaced (job_runner.py, _complete). The course's own row, and the account's, come last.
 * A trigger, `materials_touch_project_files_changed_at`, writes the course's row whenever a file is added, deleted or given
 * another status, so a transaction that does one of these takes its topics, units and job rows before it.
 */
export async function lockCourses(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, projectIds: string[]): Promise<void> {
  await tx.$executeRaw`SELECT id FROM processing_jobs WHERE project_id = ANY(${projectIds}) ORDER BY id FOR NO KEY UPDATE`
  await tx.$executeRaw`SELECT id FROM materials WHERE project_id = ANY(${projectIds}) ORDER BY id FOR NO KEY UPDATE`
  await tx.$executeRaw`SELECT id FROM topics WHERE project_id = ANY(${projectIds}) ORDER BY id FOR NO KEY UPDATE`
  await tx.$executeRaw`SELECT id FROM units WHERE project_id = ANY(${projectIds}) ORDER BY id FOR NO KEY UPDATE`
}
