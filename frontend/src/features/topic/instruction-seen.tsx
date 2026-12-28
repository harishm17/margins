'use client'

import * as React from 'react'
import type { InstructionKind } from '@/lib/learning/evidence-types'

/**
 * Records that the student was shown an idea (spec 18.5) once this view is on their screen: the reader opened at a pointer with its passage shown,
 * the explainer opened for a concept, or a worked example with its steps on the concept shown. It posts from the browser,
 * after the page has rendered, and never from the server render: a render also runs for a link prefetch, a refresh or a back navigation, none of which shows the student
 * anything, and a write inside it could still be running when the student had already gone back to the map, which then
 * read the idea as not yet shown. `keepalive` lets the post finish when the student leaves at once. The route writes one
 * event per concept a day, and one more after each fail that day, so a reload records nothing new.
 */
export function InstructionSeen({ topicId, kind, conceptId }: { topicId: string; kind: InstructionKind; conceptId: string }) {
  React.useEffect(() => {
    void fetch(`/api/topics/${topicId}/instruction`, {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, conceptIds: [conceptId], ref: conceptId }),
    }).catch(() => undefined)
  }, [topicId, kind, conceptId])
  return null
}
