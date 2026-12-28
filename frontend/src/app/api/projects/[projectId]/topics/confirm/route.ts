import { logServerError } from '@/lib/ops/log'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { id, list } from '@/lib/api/fields'
import { readJson } from '@/lib/api/read-json'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/db/prisma'
import { requireAuth } from '@/lib/auth/get-session'
import { lockCourseTopics } from '@/lib/topics/lock-topics'
import {
  ApiErrorCode,
  apiError,
  apiInternal,
  apiNotFound,
  apiUnauthorized,
  isUnauthorizedError,
} from '@/lib/api/errors'

/**
 * `topicIds`: the topics the page showed. Confirm marks the course's topics as the student's list, so it must be the list
 * they checked: when topics are being found again, or a found topic is not among the ids sent, nothing is confirmed (409)
 * and the page loads the list as it is now. In the production walk (2026-12-03) a plan made while the page was open
 * replaced the list on screen and Confirm confirmed the new one unseen. Without ids (API callers) only the first check runs.
 */
const confirmSchema = z.object({ topicIds: list(id(), 1000).optional() }).optional()

const LIST_CHANGED = 'The topic list changed while you were checking it. Check the new list, then confirm.'
const LIST_CHANGING = 'Topics are being found again. Check the list once it is ready, then confirm.'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    const session = await requireAuth()
    const limited = await enforceMutationLimit(session.user.id)
    if (limited) return limited
    const { projectId } = await params
    const body = await readJson(request, confirmSchema)
    if (!body.ok) return body.response
    const shown = body.data?.topicIds ? new Set(body.data.topicIds) : null

    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        userId: session.user.id,
      },
      select: {
        id: true,
        status: true,
      },
    })

    if (!project) {
      return apiNotFound('Project not found')
    }

    const topicCount = await prisma.topic.count({
      where: { projectId },
    })

    if (topicCount === 0) {
      return apiError(
        ApiErrorCode.CONFLICT,
        'Cannot confirm topics because none were found',
        undefined,
        409
      )
    }

    const outcome = await prisma.$transaction(async (tx) => {
      // The same lock the topic planner takes when it writes, so Confirm never lands in the middle
      // of a plan being stored (the planner checks the confirmed set under it).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`plan:${projectId}`}))`
      await lockCourseTopics(tx, projectId)
      const planning = await tx.processingJob.count({
        where: { projectId, jobType: 'extract_topics', status: { in: ['pending', 'processing'] } },
      })
      if (planning > 0) return { conflict: LIST_CHANGING }
      if (shown) {
        // Topics the student added or kept are confirmed already; the found ones waiting for Confirm are the ones checked.
        const waiting = await tx.topic.findMany({ where: { projectId, userConfirmed: false }, select: { id: true } })
        if (waiting.some((topic) => !shown.has(topic.id))) return { conflict: LIST_CHANGED }
      }
      const topics = await tx.topic.updateMany({
        where: { projectId },
        data: { userConfirmed: true },
      })
      // A completed course stays completed.
      const updated = await tx.project.update({
        where: { id: projectId },
        data: { status: project.status === 'completed' ? 'completed' : 'active' },
        select: { id: true, status: true },
      })
      return { conflict: null, topics, updated }
    })
    if (outcome.conflict !== null) return apiError(ApiErrorCode.CONFLICT, outcome.conflict, undefined, 409)

    return NextResponse.json({
      project: outcome.updated,
      topicsConfirmed: outcome.topics.count,
      totalTopics: topicCount,
    })
  } catch (error) {
    logServerError('Confirm topics error', error)

    if (isUnauthorizedError(error)) {
      return apiUnauthorized()
    }

    return apiInternal('Failed to confirm topics')
  }
}
