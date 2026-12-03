/**
 * POST /api/sample-course - copy the sample course into the signed-in student's account.
 *
 * No body. Answers { projectId, created }: created is false when the student already had the sample and this is that
 * course. Makes no model call and starts no job (lib/sample-course/copy.ts). Counted by the mutation limit and, like any new
 * course, by the course and storage quotas.
 */
import { NextResponse } from 'next/server'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { quotaErrorResponse } from '@/lib/api/quota'
import { ApiErrorCode, apiError } from '@/lib/api/errors'
import { readSession } from '@/lib/auth/get-session'
import { logServerError } from '@/lib/ops/log'
import { BundleError, sampleOffer } from '@/lib/sample-course/bundle'
import { addSampleCourse } from '@/lib/sample-course/copy'

export async function POST() {
  try {
    const session = await readSession()
    if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const limited = await enforceMutationLimit(session.user.id)
    if (limited) return limited

    // A deployment with no bundle does not offer the sample, so a request for it is for something that is not there.
    if (!(await sampleOffer())) return apiError(ApiErrorCode.NOT_FOUND, 'There is no sample course to add.', undefined, 404)

    const result = await addSampleCourse(session.user)
    return NextResponse.json(result)
  } catch (error) {
    const refused = quotaErrorResponse(error)
    if (refused) return refused
    if (error instanceof BundleError) logServerError('Sample course bundle is unusable', error)
    else logServerError('Error adding the sample course', error)
    return NextResponse.json({ error: 'Could not add the sample course' }, { status: 500 })
  }
}
