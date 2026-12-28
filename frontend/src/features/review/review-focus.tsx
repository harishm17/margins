'use client'

import { FocusHeader } from '@/components/shell/slots'
import { AiStatusBanner } from '@/features/ai/ai-status'
import { ReviewSession } from './review-session'

/** The review session screen: the focus layout's bar with the course name, then the sheet every study step uses. */
export function ReviewFocus({
  courseId,
  courseName,
  topicId,
  conceptId,
  forConceptId,
  sessionId,
}: {
  courseId: string
  courseName: string
  topicId?: string
  conceptId?: string
  forConceptId?: string
  sessionId?: string
}) {
  return (
    <>
      <FocusHeader title={courseName} />
      <AiStatusBanner />
      <div data-attempt="" className="group/topic mx-auto flex min-h-[calc(100dvh-var(--topbar-height))] w-full max-w-[1296px] flex-col px-4 md:px-10">
        <ReviewSession courseId={courseId} topicId={topicId} conceptId={conceptId} forConceptId={forConceptId} sessionId={sessionId} />
      </div>
    </>
  )
}
