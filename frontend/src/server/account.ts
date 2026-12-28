/**
 * The account behind the settings page: who is signed in and how, and deleting the account with
 * the real database and storage (the steps and their order are in lib/account/deletion).
 *
 * What goes with the account row. Every table reaches users through ON DELETE CASCADE, either
 * directly (user_id) or through a course (project_id) and its children:
 *   users -> projects -> materials -> material_chunks -> topic_chunk_mappings, topic_sources
 *                     -> topics -> topic_content, topic_quizzes, topic_progress, quiz_attempts, quiz_submissions,
 *                                  practice_progress, review_schedules, topic_sources, ...
 *                     -> units, overall_quizzes -> overall_quiz_attempts,
 *                        sample_exams -> exam_submissions, chat_threads -> chat_messages,
 *                        voice_drill_sessions -> voice_drill_attempts, learning_signals,
 *                        processing_jobs
 *   users -> processing_jobs, topic_progress, quiz_attempts, quiz_submissions (a quiz waiting for the AI goes with
 *            the account; its grading job is stopped first), overall_quiz_attempts,
 *            exam_submissions, voice_drill_sessions, voice_drill_attempts, learning_signals,
 *            review_schedules, practice_progress, chat_threads
 * The one exception is llm_usage_events (ON DELETE SET NULL): its rows are kept, unlinked, so the
 * global daily cap still counts the money. ai_status is global and holds nothing per user.
 */

import { prisma } from '@/lib/db/prisma'
import { deleteAccount, type DeletionResult, type DeletionStore } from '@/lib/account/deletion'
import {
  deleteFile,
  deleteUserFiles,
  queueDeletionAfterFailure,
  storedFolderPath,
  writeDeletionRecord,
} from '@/lib/storage/files'
import { recordOpsEvent } from '@/lib/ops/events'
import { withTransactionRetry } from '@/lib/learning/transaction-retry'
import { materialStoragePaths } from '@/lib/materials/references'
import { lockCourses } from '@/lib/topics/lock-topics'

export type AccountDetails = {
  email: string
  name: string | null
  /** 'google' when the account signs in with Google. */
  signInProvider: string | null
}

export async function getAccountDetails(userId: string): Promise<AccountDetails | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, name: true, oauthProvider: true },
  })
  return user ? { email: user.email, name: user.name, signInProvider: user.oauthProvider } : null
}

/** The error a stopped job carries. Nobody sees it: the account and the job go together. */
export const ACCOUNT_DELETED_CODE = 'ACCOUNT_DELETED'

const store: DeletionStore = {
  async accountExists(userId) {
    return (await prisma.user.count({ where: { id: userId } })) > 0
  },

  async stopJobs(userId) {
    // Failed and not retryable: the AI service claims only pending jobs (and processing ones whose
    // lease ran out), the reaper re-dispatches only those, and a worker that is running loses its
    // lease at its next heartbeat.
    const { count } = await prisma.processingJob.updateMany({
      where: { OR: [{ userId }, { project: { userId } }], status: { in: ['pending', 'processing'] } },
      data: {
        status: 'failed',
        errorCode: ACCOUNT_DELETED_CODE,
        errorMessage: 'The account was deleted.',
        retryable: false,
        leaseUntil: null,
        completedAt: new Date(),
      },
    })
    return count
  },

  async storedFilePaths(userId) {
    return materialStoragePaths(prisma, { userId })
  },

  async removeAccount(userId) {
    // The account's courses are locked first, in the order every other write uses (lib/topics/lock-topics.ts). Then one
    // statement, in the database (migration 20261121000000_account_deletion): lock the user
    // row, unlink its ledger rows (kept for the global daily cap), delete the row. The lock makes
    // every concurrent ledger insert for this user wait, then land unlinked, so nothing can slip in
    // between the unlinking and the delete. False when the row was already gone.
    return withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const courses = await tx.project.findMany({ where: { userId }, select: { id: true } })
          await lockCourses(tx, courses.map((course) => course.id))
          const [row] = await tx.$queryRaw<{ deleted: boolean }[]>`SELECT delete_user_account(${userId}) AS deleted`
          return row?.deleted === true
        },
        { timeout: 60_000 }
      )
    )
  },
}

/** Deletes the account and everything it owns. Throws AccountDeletionError when a step fails. */
export function deleteUserAccount(userId: string): Promise<DeletionResult> {
  return deleteAccount(userId, {
    store,
    files: {
      deleteFile,
      deleteUserFiles,
      recordDeletion: (id) => writeDeletionRecord(id),
      queueFolder: (id) => queueDeletionAfterFailure(storedFolderPath(`${id}/`), 'account_deleted'),
    },
    note: recordOpsEvent,
  })
}
