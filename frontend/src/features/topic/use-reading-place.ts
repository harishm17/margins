'use client'

import * as React from 'react'
import { useServerDraft } from '@/features/learning/use-server-draft'
import { useOptionalTopic } from './topic-provider'

type Place = { chunkId: string; revision: string }

const parsePlace = (raw: unknown): Place | null => {
  const { chunkId, revision } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return typeof chunkId === 'string' && typeof revision === 'string' ? { chunkId, revision } : null
}

/** A passage counts as being read once the page has rested on it this long, so a flick to the end of the page is not reading. */
const SETTLE_MS = 2000

type Reading = {
  topicId: string
  /** The passages in reading order. */
  chunkIds: readonly string[]
  /** Which text this is (`ReaderData.revision`): a place kept in another version of it is not offered. */
  revision: string
  domId: (chunkId: string) => string
  /** The student pressed "I've read it": the place stops moving. */
  finished: boolean
  /** That has been saved, so there is no place left to come back to. */
  saved: boolean
  /** This visit is not the reading itself (a pointer to one idea), so the place stays as it was. */
  paused: boolean
}

/**
 * Where the student is in a reading they have not finished: the last passage the page rested on. It is kept with their other
 * unfinished work (a server draft), so it is there after a closed tab and on another device, and it goes when the reading is
 * marked read.
 *
 * Returns the passage they had reached when the page opened (null when nothing is kept). The first passage is never kept: it is
 * where every visit opens, so resting there is not a place to come back to and does not replace one. A passage the student was
 * taken to by a link is not kept either while the page still stands where the link put it.
 */
export function useReadingPlace({ topicId, chunkIds, revision, domId, finished, saved, paused }: Reading): string | null {
  const projectId = useOptionalTopic()?.courseId ?? null
  const { value, status, set, clear } = useServerDraft<Place>('reader', topicId, { projectId, topicId, parse: parsePlace })
  const loaded = status !== 'loading'
  const reading = !finished && !paused
  const kept = value && value.revision === revision ? chunkIds.indexOf(value.chunkId) : -1
  const [opened, setOpened] = React.useState<string | null | undefined>(undefined)
  if (opened === undefined && loaded) setOpened(kept > 0 ? chunkIds[kept] : null)

  const last = React.useRef(kept)
  React.useEffect(() => {
    last.current = kept
  }, [kept])

  React.useEffect(() => {
    if (!reading || !loaded) return
    let timer: number | undefined
    const topOf = (chunkId: string) => document.getElementById(domId(chunkId))?.getBoundingClientRect().top
    const settle = () => {
      let at = 0
      for (let index = 1; index < chunkIds.length; index += 1) {
        const top = topOf(chunkIds[index])
        if (top === undefined || top > window.innerHeight * 0.5) break
        at = index
      }
      if (at === 0 || at === last.current) return
      // Every way of being taken to a passage names it in the address; once its start has left the screen the student is reading.
      const linked = chunkIds.find((chunkId) => window.location.hash === `#${domId(chunkId)}`)
      const start = linked === undefined ? undefined : topOf(linked)
      if (start !== undefined && start >= 0 && start < window.innerHeight) return
      last.current = at
      set({ chunkId: chunkIds[at], revision })
    }
    const onScroll = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(settle, SETTLE_MS)
    }
    // The student may have scrolled while the saved place was still loading.
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('scroll', onScroll)
    }
  }, [reading, loaded, chunkIds, revision, domId, set])

  React.useEffect(() => {
    if (saved && loaded && value) void clear()
  }, [saved, loaded, value, clear])

  return reading ? (opened ?? null) : null
}
