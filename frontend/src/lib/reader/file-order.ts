/**
 * The one order of a course's files, in the web app. The same order as ai-service (`app/services/file_order.py`): the file's
 * position in the batch it was uploaded with (`uploadPosition`, stored at upload), then its upload time, then its id. A
 * student drops several files at once and they upload side by side, so the arrival time alone says little about the order
 * they were chosen in. Files uploaded before the position was stored have position 0 and keep their old order among themselves.
 */

export type FilePlace = { uploadPosition: number; uploadedAt: Date }

/** Prisma `orderBy` terms for the lists that show the newest file first: the exact reverse of the file order. */
export const FILE_ORDER_NEWEST_FIRST = [{ uploadPosition: 'desc' }, { uploadedAt: 'desc' }, { id: 'desc' }] as const

/** `a` before `b` in the file order; the ids break a tie (plain code-unit order). */
export function compareFiles(a: FilePlace & { id: string }, b: FilePlace & { id: string }): number {
  if (a.uploadPosition !== b.uploadPosition) return a.uploadPosition - b.uploadPosition
  const time = a.uploadedAt.getTime() - b.uploadedAt.getTime()
  if (time !== 0) return time
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
