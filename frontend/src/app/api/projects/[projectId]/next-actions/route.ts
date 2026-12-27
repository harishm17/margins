import { logServerError } from '@/lib/ops/log'
import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/get-session'
import { nextActionsFromStep, setupNextAction } from '@/lib/learning/next-actions'
import { courseNextStep } from '@/server/queries/next-step'
import { resolveTimeZone } from '@/lib/learning/time-zone'
import {
  apiInternal,
  apiNotFound,
  apiUnauthorized,
  isUnauthorizedError,
} from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

// `step` is what the end of a task shows as "Next today" (features/learning/next-today.tsx); `actions` is kept for API clients.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    const auth = await requireAuth()
    const { projectId } = await params

    const tz = new URL(request.url).searchParams.get('tz')
    const timeZone = resolveTimeZone(tz)
    const next = await courseNextStep(auth.user.id, projectId, timeZone)
    if (!next) {
      return apiNotFound('Project not found')
    }

    // While the course is being set up the next action is the setup step; after that, today's plan.
    const { data, step } = next
    const setup = setupNextAction(projectId, data.course.setup, data.course.topics.length)
    const actions = setup ? [setup] : nextActionsFromStep(step, data.plan)
    return NextResponse.json({
      generatedAt: new Date().toISOString(),
      actions,
      step,
    })
  } catch (error) {
    logServerError('Next actions error', error)
    if (isUnauthorizedError(error)) return apiUnauthorized()
    return apiInternal('Failed to load next actions')
  }
}
