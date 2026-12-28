/**
 * The server-side draft store (spec §18.7): one row per (user, surface, scopeKey) holding what a
 * student is in the middle of writing, so a closed tab, a reload or another device loses nothing.
 *
 * - Every function takes the signed-in user's id and filters on it; a draft is never reachable by
 *   another user. A write also needs the project (and the topic, when given) to be the user's.
 * - A write is a compare-and-set on `version`. Version 0 means "I believe there is no draft".
 *   A stale version returns `conflict` with the stored draft (or null when it is gone); the client
 *   decides which side is newer (use-server-draft.ts).
 * - Clearing a draft empties its row (`payload` becomes JSON null) and keeps counting its version, so a number never means
 *   two drafts: a save or a delete that arrives late names a version that is past and does nothing. A cleared row reads as
 *   no draft, does not count toward the cap, and expires like any other.
 * - A payload is at most 16 KB and must match the surface's shape (draft-contract.ts).
 * - A draft expires 14 days after its last write. An expired draft reads as absent and is removed;
 *   each write deletes the user's other expired drafts (no cron).
 * - A `quiz` draft may name a topic's legacy first quiz (set id `legacy`) while the topic has no quiz sets.
 * - Creating a `quiz` draft for a set with an attempt today (the student's zone) is refused with
 *   `retry_tomorrow`. Resuming an existing quiz draft never is.
 */

import { quota } from '@/lib/api/quota'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { retryOpensAt } from '@/lib/learning/missed'
import { asQuestionList } from '@/lib/learning/quiz-questions'
import {
  DRAFT_TTL_MS,
  MAX_DRAFTS_PER_USER,
  parseDraftKey,
  quizSetOfKey,
  surfaceNamesTopic,
  topicOfKey,
  type DraftSurface,
} from './draft-contract'
import { validateDraftPayload } from './draft-payloads'

export { MAX_DRAFTS_PER_USER, MAX_DRAFT_BYTES, DRAFT_TTL_MS } from './draft-contract'

export type StoredDraft = { payload: unknown; version: number; updatedAt: Date; expiresAt: Date }

export type SaveDraftInput = {
  surface: DraftSurface
  key: string
  projectId: string
  topicId?: string | null
  payload: unknown
  /** The version the client last saw, a cleared draft's included; 0 when it believes there never was one. */
  version: number
  /**
   * The number of the client's newest save or clear before this one, those still on their way included: this one is numbered
   * after it, so a clear that was meant for them misses it. A tab from before 2026-12-28 does not send it, and does not know the
   * version of a cleared draft either: its 0 also starts a draft over a cleared one.
   */
  through?: number
}

export type ClearDraftInput = {
  /** Only the draft at this version is meant; anything else was written since and stays. */
  version?: number
  /** The newest version the client's own saves can have made, those still on their way included. Without `version`, everything up to it is meant. */
  through?: number
  /** Where the draft belongs. With it, a clear that overtakes the draft's first save leaves a cleared row for that save to meet. */
  projectId?: string
  topicId?: string | null
}
/** `cleared`: whether there was a draft to clear. `kept`: a draft that was not meant is there. `version`: of the row now, 0 without one. */
export type ClearDraftResult = { cleared: boolean; kept: boolean; version: number }

export type SaveDraftResult =
  | { status: 'saved'; draft: StoredDraft }
  /** `version` is the row's, also when it is cleared; 0 without a row. */
  | { status: 'conflict'; draft: StoredDraft | null; version: number }
  | { status: 'retry_tomorrow'; opensAt: Date }
  | { status: 'not_found' }
  | { status: 'invalid'; message: string }
  | { status: 'too_large'; message: string }
  | { status: 'too_many' }

type Options = { now?: Date; timeZone?: string }

const toStored = (row: { payload: Prisma.JsonValue; version: number; updatedAt: Date; expiresAt: Date }): StoredDraft => ({
  payload: row.payload,
  version: row.version,
  updatedAt: row.updatedAt,
  expiresAt: row.expiresAt,
})

const where = (userId: string, surface: DraftSurface, key: string) => ({ userId_surface_scopeKey: { userId, surface, scopeKey: key } })

const conflictWith = (row: Parameters<typeof toStored>[0] | null): SaveDraftResult => ({ status: 'conflict', draft: row && row.payload !== null ? toStored(row) : null, version: row?.version ?? 0 })

/** The row, live or cleared, or null. An expired row is deleted on the way, so it can be written again from scratch. */
async function findRow(userId: string, surface: DraftSurface, key: string, now: Date) {
  const row = await prisma.studyDraft.findUnique({ where: where(userId, surface, key) })
  if (!row) return null
  if (row.expiresAt.getTime() <= now.getTime()) {
    await prisma.studyDraft.deleteMany({ where: { id: row.id, expiresAt: { lte: now } } })
    return null
  }
  return row
}

/** When a quiz set was last taken (graded, or submitted and waiting for the AI), or null. */
async function lastTakenAt(userId: string, topicId: string, quizSetId: string): Promise<Date | null> {
  // Attempts and submissions on the legacy first quiz carry no set id.
  const setId = quizSetId === LEGACY_QUIZ_SET ? null : quizSetId
  const [attempt, submission] = await Promise.all([
    prisma.quizAttempt.findFirst({ where: { userId, topicId, quizSetId: setId }, orderBy: { takenAt: 'desc' }, select: { takenAt: true } }),
    prisma.quizSubmission.findFirst({ where: { userId, topicId, quizSetId: setId }, orderBy: { submittedAt: 'desc' }, select: { submittedAt: true } }),
  ])
  const times = [attempt?.takenAt, submission?.submittedAt].filter((t): t is Date => !!t)
  return times.length ? new Date(Math.max(...times.map((t) => t.getTime()))) : null
}

/** The set id the quiz view gives the first quiz of a topic that predates quiz sets (it has no TopicQuiz row). */
const LEGACY_QUIZ_SET = 'legacy'

/**
 * Whether the topic has this quiz. The legacy first quiz is the topic's own `topic_quiz` content, and only counts while
 * the topic has no quiz sets: the first set copies it into a row of its own, and the view then opens that row.
 */
async function quizSetExists(topicId: string, quizSetId: string): Promise<boolean> {
  if (quizSetId !== LEGACY_QUIZ_SET) return !!(await prisma.topicQuiz.findFirst({ where: { id: quizSetId, topicId }, select: { id: true } }))
  const [content, sets] = await Promise.all([
    prisma.topicContent.findUnique({ where: { topicId_contentType: { topicId, contentType: 'topic_quiz' } }, select: { contentData: true } }),
    prisma.topicQuiz.count({ where: { topicId } }),
  ])
  return sets === 0 && asQuestionList(content?.contentData) !== null
}

/**
 * The user's draft, or null, and the version its row is at (0 without a row, a cleared row's own number). A key that is not this
 * surface's shape reads as absent. A quiz draft whose set no longer exists is deleted and reads as absent.
 */
export async function readDraft(userId: string, surface: DraftSurface, key: string, options: Options = {}): Promise<{ draft: StoredDraft | null; version: number }> {
  const none = { draft: null, version: 0 }
  if (!parseDraftKey(surface, key)) return none
  const now = options.now ?? new Date()
  const row = await findRow(userId, surface, key, now)
  if (!row) return none
  if (row.payload === null) return { draft: null, version: row.version }
  if (surface === 'quiz') {
    const topicId = topicOfKey('quiz', key)
    const setId = quizSetOfKey(key)
    if (!topicId || !setId || !(await quizSetExists(topicId, setId))) {
      await prisma.studyDraft.deleteMany({ where: { id: row.id } })
      return none
    }
  }
  return { draft: toStored(row), version: row.version }
}

export const loadDraft = async (...args: Parameters<typeof readDraft>): Promise<StoredDraft | null> => (await readDraft(...args)).draft

/** Whether the project is the user's, and the topic (when given) is in it. */
async function ownsPlace(userId: string, projectId: string, topicId: string | null): Promise<boolean> {
  if (!(await prisma.project.findFirst({ where: { id: projectId, userId }, select: { id: true } }))) return false
  return !topicId || !!(await prisma.topic.findFirst({ where: { id: topicId, projectId }, select: { id: true } }))
}

/** How far a client's own count can be ahead of its row: one for each save or clear the server has not seen. Any number past it is not a real one. */
const MAX_AHEAD = 10_000

/** The version that a save or a clear makes of a row at `at`: after the client's earlier ones too. */
const nextVersion = (at: number, through = 0) => Math.max(at, Math.min(through, at + MAX_AHEAD)) + 1

/** Clears the user's draft: the one `input` means, or without limits whatever is there. Clearing what is not there is not an error. */
export async function clearDraft(userId: string, surface: DraftSurface, key: string, input: ClearDraftInput = {}, options: Options = {}): Promise<ClearDraftResult> {
  const now = options.now ?? new Date()
  const expiresAt = new Date(now.getTime() + DRAFT_TTL_MS)
  const { version, through = 0 } = input
  // Compare-and-set, again when a save lands in between.
  for (let round = 0; ; round++) {
    const row = await findRow(userId, surface, key, now)
    const at = row?.version ?? 0
    const live = !!row && row.payload !== null
    const meant = version !== undefined ? at === version : input.through === undefined || at <= through
    if (live && !meant) return { cleared: false, kept: true, version: at }
    // Nothing to clear, and no save on its way that could still be taken for a new draft.
    if (!live && through <= at) return { cleared: false, kept: false, version: at }
    const next = nextVersion(at, through)
    if (row) {
      const { count } = await prisma.studyDraft.updateMany({ where: { id: row.id, version: at }, data: { payload: Prisma.JsonNull, version: next, updatedAt: now, expiresAt } })
      if (count === 1) {
        await dropOldCleared(userId)
        return { cleared: live, kept: false, version: next }
      }
    } else {
      const topicId = input.topicId ?? null
      if (!input.projectId || (surfaceNamesTopic(surface) && topicOfKey(surface, key) !== topicId) || !(await ownsPlace(userId, input.projectId, topicId))) {
        return { cleared: false, kept: false, version: 0 }
      }
      const { count } = await prisma.studyDraft.createMany({
        data: [{ userId, projectId: input.projectId, topicId, surface, scopeKey: key, payload: Prisma.JsonNull, version: next, createdAt: now, updatedAt: now, expiresAt }],
        skipDuplicates: true,
      })
      if (count === 1) {
        await dropOldCleared(userId)
        return { cleared: false, kept: false, version: next }
      }
    }
    if (round === 4) throw new Error('The draft kept changing while it was being cleared')
  }
}

/** Cleared rows are not under the cap on drafts, so they have one of the same size: the oldest go first. */
async function dropOldCleared(userId: string): Promise<void> {
  const old = await prisma.studyDraft.findMany({ where: { userId, payload: { equals: Prisma.JsonNull } }, orderBy: { updatedAt: 'desc' }, skip: MAX_DRAFTS_PER_USER, select: { id: true } })
  if (old.length > 0) await prisma.studyDraft.deleteMany({ where: { id: { in: old.map((row) => row.id) }, payload: { equals: Prisma.JsonNull } } })
}

export async function saveDraft(userId: string, input: SaveDraftInput, options: Options = {}): Promise<SaveDraftResult> {
  const now = options.now ?? new Date()
  const { surface, key } = input
  const topicId = input.topicId ?? null

  // Shape first: a bad request is told so whoever owns the project.
  if (!parseDraftKey(surface, key)) return { status: 'invalid', message: 'Draft key does not match the surface.' }
  if (!Number.isInteger(input.version) || input.version < 0) return { status: 'invalid', message: 'Version must be a whole number from 0.' }
  const keyTopic = topicOfKey(surface, key)
  if (surfaceNamesTopic(surface) && keyTopic !== topicId) return { status: 'invalid', message: 'Draft key and topic disagree.' }
  const checked = validateDraftPayload(surface, input.payload)
  if (!checked.ok) return { status: checked.reason, message: checked.message }

  // Ownership: the project is the user's, and the topic is in it.
  if (!(await ownsPlace(userId, input.projectId, topicId))) return { status: 'not_found' }

  // The user's other expired drafts go; this one is handled below so a client's version is judged against what is live.
  await prisma.studyDraft.deleteMany({ where: { userId, expiresAt: { lte: now }, NOT: { surface, scopeKey: key } } })

  const payload = checked.payload as Prisma.InputJsonValue
  const expiresAt = new Date(now.getTime() + DRAFT_TTL_MS)
  const existing = await findRow(userId, surface, key, now)
  const at = existing?.version ?? 0
  const overCleared = !!existing && existing.payload === null && input.version === 0 && input.through === undefined
  if (input.version !== at && !overCleared) return conflictWith(existing)

  const version = nextVersion(at, input.through)
  const write = { version, payload, updatedAt: now, expiresAt, projectId: input.projectId, topicId }
  // Compare-and-set: only the writer who saw the stored version wins.
  const update = async (tx: Pick<Prisma.TransactionClient, 'studyDraft'>, id: string, more: { createdAt?: Date } = {}) => {
    const { count } = await tx.studyDraft.updateMany({ where: { id, version: at }, data: { ...write, ...more } })
    return count === 1 ? tx.studyDraft.findUniqueOrThrow({ where: { id } }) : 'stale'
  }
  if (existing && existing.payload !== null) {
    const row = await update(prisma, existing.id)
    return row === 'stale' ? conflictWith(await findRow(userId, surface, key, now)) : { status: 'saved', draft: toStored(row) }
  }

  // A new draft, over a cleared row or without one.
  if (surface === 'quiz') {
    const setId = quizSetOfKey(key)
    if (!topicId || !setId || !(await quizSetExists(topicId, setId))) return { status: 'not_found' }
    const opensAt = retryOpensAt(await lastTakenAt(userId, topicId, setId), options.timeZone ?? 'UTC', now)
    if (opensAt) return { status: 'retry_tomorrow', opensAt }
  }
  try {
    const created = await prisma.$transaction(async (tx) => {
      if (await quota(tx, { id: userId }, 'drafts', { now })) return null
      if (existing) return update(tx, existing.id, { createdAt: now })
      return tx.studyDraft.create({ data: { ...write, userId, surface, scopeKey: key, createdAt: now } })
    })
    if (!created) return { status: 'too_many' }
    return created === 'stale' ? conflictWith(await findRow(userId, surface, key, now)) : { status: 'saved', draft: toStored(created) }
  } catch (error) {
    // Another tab created it between our read and our write.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return conflictWith(await findRow(userId, surface, key, now))
    throw error
  }
}
