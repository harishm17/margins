'use client'

import Link from 'next/link'
import { X } from '@phosphor-icons/react/dist/ssr'
import { MathText } from '@/components/ui/math-text'
import { useTopic } from './topic-provider'

const EXIT = '-ml-3 inline-flex size-11 shrink-0 items-center justify-center rounded-control text-fg-2 hover:bg-surface-2 hover:text-fg'

/**
 * The small header of an attempt on a phone (a warm-up question, a recall answer, a practice problem, a quiz): who this is
 * (the topic), what the student is on and the way out, the pattern of the mock exam's and the review's focus bar. While it shows, the topic's own
 * header and five-step path are hidden (`group-data-[attempt]/topic:max-sm:hidden`), so the question and its next action
 * are the first things on the screen. It is not drawn on a wide screen, where the path costs nothing, nor outside an
 * attempt (the lobbies and results keep the whole path).
 */
export function AttemptBar({ courseId, name }: { courseId: string; name: string }) {
  const { attempt } = useTopic()
  if (!attempt) return null
  return (
    <div data-testid="attempt-bar" className="sticky top-(--topbar-height) z-sticky -mx-4 flex min-h-12 items-center gap-1 border-b border-border bg-canvas px-4 sm:hidden">
      {attempt.onExit ? (
        <button type="button" aria-label="Exit" className={EXIT} onClick={attempt.onExit}>
          <X aria-hidden="true" className="size-[18px]" />
        </button>
      ) : (
        <Link href={attempt.exitHref ?? `/courses/${courseId}/topics`} aria-label="Exit" className={EXIT}>
          <X aria-hidden="true" className="size-[18px]" />
        </Link>
      )}
      <h1 className="min-w-0 flex-1 truncate text-body-strong text-fg">
        <MathText>{name}</MathText>
      </h1>
      {attempt.status ? <p className="shrink-0 pl-2 text-small text-fg-2 tabular">{attempt.status}</p> : null}
    </div>
  )
}
