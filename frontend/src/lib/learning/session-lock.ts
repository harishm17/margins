import type { Prisma } from '@prisma/client'

/** One writer at a time per item session, until the transaction ends. */
export const lockSession = (tx: Prisma.TransactionClient, sessionId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`item_session:${sessionId}`}))`
