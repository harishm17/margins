'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import { Skeleton, SkeletonText } from './skeleton'

/**
 * Markdown loads as its own chunk, only where it is used. The server renders the text into the first response; the
 * placeholder covers moves inside the app. Each wrapper is memoised for the time between the two, when the text is on screen
 * and the chunk is not here yet: a parent that renders again with the same text must not reach the block, because React
 * would then drop the server's text and show the placeholder until the chunk arrives.
 */
export const LazyMarkdown = React.memo(
  dynamic(() => import('./markdown').then((m) => m.Markdown), {
    loading: () => (
      <div className="flex flex-col gap-4" aria-hidden="true">
        <Skeleton className="h-6 w-2/5 rounded-chip" />
        <SkeletonText lines={4} />
      </div>
    ),
  })
)

/** A "Check yourself" block outside markdown (the gap explainer's), sharing the markdown chunk. */
export const LazyCheckYourself = React.memo(
  dynamic(() => import('./markdown').then((m) => m.CheckYourself), {
    loading: () => <Skeleton className="h-28 w-full rounded-card" aria-hidden="true" />,
  })
)

export const LazyMarkdownInline = React.memo(
  dynamic(() => import('./markdown').then((m) => m.MarkdownInline), {
    loading: () => null,
  })
)
