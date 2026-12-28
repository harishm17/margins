'use client'

import * as React from 'react'
import { useServerDraft } from '@/features/learning/use-server-draft'
import { useOptionalTopic } from './topic-provider'

type Place = { chunkId: string }

const parsePlace = (raw: unknown): Place | null => {
  const chunkId = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).chunkId : null
  return typeof chunkId === 'string' ? { chunkId } : null
}

/** A passage counts as reached once it has stayed on the screen this long, so a flick to the end of the page is not reading. */
const SETTLE_MS = 2000

/**
 * How far the student has got in a reading they have not finished. It is kept with their other unfinished work (a server
 * draft), so it is there after a closed tab and on another device, and it goes when the reading is marked read.
 *
 * Returns the passage they had reached when the page opened (null at the start of the reading, or when nothing is kept).
 * The place only moves forward: opening the topic again and looking at the first page does not lose it. `paused`: this visit is
 * not the reading itself, so the place stays as it was.
 */
export function useReadingPlace(topicId: string, chunkIds: readonly string[], domId: (chunkId: string) => string, { finished, paused }: { finished: boolean; paused: boolean }): string | null {
  const projectId = useOptionalTopic()?.courseId ?? null
  const { value, status, set, clear } = useServerDraft<Place>('reader', topicId, { projectId, topicId, parse: parsePlace })
  const loaded = status !== 'loading'
  const reading = !finished && !paused
  const saved = value ? chunkIds.indexOf(value.chunkId) : -1
  const [opened, setOpened] = React.useState<string | null | undefined>(undefined)
  if (opened === undefined && loaded) setOpened(saved > 0 ? chunkIds[saved] : null)

  const reached = React.useRef(0)
  React.useEffect(() => {
    if (loaded) reached.current = Math.max(reached.current, saved)
  }, [loaded, saved])

  React.useEffect(() => {
    if (!reading || !loaded) return
    let timer: number | undefined
    const settle = () => {
      const line = window.innerHeight * 0.5
      let at = 0
      for (let index = 1; index < chunkIds.length; index += 1) {
        const box = document.getElementById(domId(chunkIds[index]))?.getBoundingClientRect()
        if (!box || box.top > line) break
        at = index
      }
      if (at <= reached.current) return
      reached.current = at
      set({ chunkId: chunkIds[at] })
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
  }, [reading, loaded, chunkIds, domId, set])

  // Read to the end: there is no place left to come back to.
  React.useEffect(() => {
    if (finished && loaded && value) void clear()
  }, [finished, loaded, value, clear])

  return reading ? (opened ?? null) : null
}
