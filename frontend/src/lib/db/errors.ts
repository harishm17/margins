import { Prisma } from '@prisma/client'

/** Another write already created the row (a unique constraint refused this one). */
export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
