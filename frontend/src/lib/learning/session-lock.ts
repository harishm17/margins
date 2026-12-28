import type { Prisma } from '@prisma/client'

/** One writer at a time per item session, until the transaction ends. */
export const lockSession = (tx: Prisma.TransactionClient, sessionId: string) =>
  lockSessions(tx, [sessionId])

/** The same for several, in id order, in one statement: a merge can name hundreds. */
export const lockSessions = (tx: Prisma.TransactionClient, sessionIds: string[]) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('item_session:' || id)) FROM (SELECT id FROM unnest(${sessionIds}::text[]) AS id ORDER BY id) AS ordered`
