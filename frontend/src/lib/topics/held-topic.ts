import type { Prisma } from '@prisma/client'

/**
 * For writes that store the result of something slow (a grade or a tutor reply that was paid for) against a topic or a file
 * read before it began. The student may have merged or deleted the topic, or deleted the file, while it ran. The write then
 * goes where the topic's work went, or without the file; it does not fail on the foreign key and lose the result.
 *
 * Every lock here is FOR SHARE: these writes do not wait for each other, and a merge or a delete, which locks the topics first
 * (lock-topics.ts), waits for them. The order is the one all writes of a course keep: files, then topics.
 */
type Tx = Pick<Prisma.TransactionClient, '$queryRaw' | 'concept' | 'topicQuiz'>

/** Keeps the topics as they are until the transaction ends. In id order. */
export async function shareTopics(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, topicIds: string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM topics WHERE id = ANY(${[...new Set(topicIds)]}) ORDER BY id FOR SHARE`
}

/** The same for every topic of a course: for a transaction that also waits for another one (an evidence write on its own connection). */
export async function shareCourseTopics(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM topics WHERE project_id = ${projectId} ORDER BY id FOR SHARE`
}

/**
 * The topic to write to, held until the transaction ends: the one asked for, or the one it was merged into. A merge deletes
 * the topic and keeps no note of it, but it moves its concepts and quiz sets, so where these are now says where it went.
 * Null when the topic was deleted.
 */
export async function holdTopic(tx: Tx, topicId: string, moved: { conceptIds?: string[]; quizSetId?: string | null }): Promise<string | null> {
  const held = async (id: string) => (await tx.$queryRaw<{ id: string }[]>`SELECT id FROM topics WHERE id = ${id} FOR SHARE`).length > 0
  if (await held(topicId)) return topicId
  const candidates = [
    ...(moved.quizSetId ? await tx.topicQuiz.findMany({ where: { id: moved.quizSetId }, select: { topicId: true } }) : []),
    ...(moved.conceptIds?.length ? await tx.concept.findMany({ where: { id: { in: moved.conceptIds } }, orderBy: { id: 'asc' }, select: { topicId: true } }) : []),
  ]
  for (const id of new Set(candidates.map((row) => row.topicId))) if (await held(id)) return id
  return null
}

/** Whether the file still exists; if so it stays until the transaction ends. Before any topic is held. */
export async function holdFile(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, materialId: string): Promise<boolean> {
  return (await tx.$queryRaw<{ id: string }[]>`SELECT id FROM materials WHERE id = ${materialId} FOR SHARE`).length > 0
}
