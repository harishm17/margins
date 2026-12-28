'use client'

import * as React from 'react'
import { CheckCircle, Info, WarningCircle } from '@phosphor-icons/react/dist/ssr'
import { useAiStatus, useWaitedFor } from '@/features/ai/ai-status'
import { waitingLabel } from '@/lib/ai/messages'
import { isWaitingForAi, WAITING_FOR_AI_STAGE } from '@/lib/jobs/poll-job'
import { fillResetTime } from '@/lib/budget/copy'
import { describeJobFailure } from '@/lib/jobs/failure-message'
import { formatElapsed } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { Progress } from './progress'
import { Spinner } from './spinner'

export const STAGE_LABELS: Record<string, string> = {
  pending: 'Waiting to start',
  retrying: 'Trying again',
  validating: 'Checking the file',
  chunking: 'Reading pages',
  embedding: 'Getting your pages ready for study and search',
  extracting: 'Finding topics',
  generating: 'Writing',
  saving: 'Saving',
  grading: 'Grading answers',
}

/**
 * The words for a job stage, or a neutral fallback for one we do not know. A queued job that has
 * already run is waiting for its retry (the AI service puts it back after a passing failure). A job held
 * for the AI says what it waits for: `until` comes from the AI status (`useWaitedFor`).
 */
export function stageLabel(stage: string | null | undefined, status?: string, attemptCount?: number, until?: string): string {
  if (status === 'queued' || status === 'pending') {
    if (stage === WAITING_FOR_AI_STAGE) return waitingLabel(until ?? 'AI is available again')
    return attemptCount && attemptCount > 0 ? STAGE_LABELS.retrying : STAGE_LABELS.pending
  }
  // Pages read from their images report a count after the colon ("reading_images:3/40"); the file's row shows it.
  if (stage?.startsWith('reading_images:')) return 'Reading pages from images'
  return (stage && STAGE_LABELS[stage]) || 'Working on it'
}

/** The parts of a job this component reads (a NormalizedJob satisfies it). */
export type JobStatusJob = {
  status: 'queued' | 'processing' | 'completed' | 'failed'
  stage?: string | null
  progressPercent?: number
  errorCode?: string | null
  retryable?: boolean
  attemptCount?: number
  jobType?: string
}

export const TIMEOUT_NOTE = 'Still working in the background. You can leave this page.'

type JobStatusProps = {
  job: JobStatusJob | null
  /** Replaces the stage words, e.g. "Writing your exam". */
  label?: string
  /** When the work started, for the elapsed time. */
  since?: Date | string | number | null
  /** The poller gave up waiting; the job itself is still running. */
  timedOut?: boolean
  /** Shows "Try again" on a retryable failure. */
  onRetry?: () => void
  retrying?: boolean
  showProgress?: boolean
  /** `quiz`: the stage words of a quiz set being written ("Preparing your questions"). */
  variant?: 'quiz'
  className?: string
}

/** Calls back every second. */
export const subscribeToClock = (callback: () => void) => {
  const timer = setInterval(callback, 1000)
  return () => clearInterval(timer)
}

/** The current whole second, ticking while `running`. Null on the server. */
export function useClockSecond(running: boolean): number | null {
  return React.useSyncExternalStore(
    running ? subscribeToClock : () => () => {},
    () => Math.floor(Date.now() / 1000),
    () => null
  )
}

/** Seconds since `since`, ticking once a second while `running`. Null on the server. */
export function useElapsed(since: JobStatusProps['since'], running: boolean): number | null {
  const second = useClockSecond(running)
  if (!running || since === null || since === undefined || second === null) return null
  return Math.max(0, second - new Date(since).getTime() / 1000)
}

/** The one way to show a background job. Announces changes politely. */
export function JobStatus({
  job,
  label,
  since,
  timedOut,
  onRetry,
  retrying,
  showProgress = true,
  variant,
  className,
}: JobStatusProps) {
  const running = !job || job.status === 'queued' || job.status === 'processing'
  // A job held for the AI waits for the reset or for the outage to end, so its elapsed time says nothing.
  const waiting = isWaitingForAi(job)
  const elapsed = useElapsed(since, running && !timedOut && !waiting)
  const { blocked } = useAiStatus()
  const until = useWaitedFor()

  let icon: React.ReactNode
  let text: React.ReactNode
  let meta: React.ReactNode = null
  let progress: React.ReactNode = null
  let action: React.ReactNode = null

  if (job?.status === 'failed') {
    icon = <WarningCircle aria-hidden="true" className="size-4 shrink-0 text-danger" />
    text = fillResetTime(describeJobFailure(job.errorCode, job.jobType))
    // Not while AI is unavailable or the allowance is used: the banner or the note says why.
    if (job.retryable !== false && onRetry && !blocked) {
      action = (
        <Button size="sm" variant="secondary" onClick={onRetry} loading={retrying}>
          Try again
        </Button>
      )
    }
  } else if (job?.status === 'completed') {
    icon = <CheckCircle aria-hidden="true" weight="fill" className="size-4 shrink-0 text-accent" />
    text = label ?? 'Done'
  } else if (timedOut) {
    icon = <Info aria-hidden="true" className="size-4 shrink-0 text-fg-3" />
    text = <span className="font-normal text-fg-2">{TIMEOUT_NOTE}</span>
  } else {
    icon = <Spinner className="text-accent" />
    text =
      job?.status === 'queued' && (job.attemptCount || waiting)
        ? stageLabel(job.stage, job.status, job.attemptCount, until)
        : (label ?? stageLabel(job?.stage, job?.status ?? 'queued'))
    // A new quiz set is "Preparing your questions", not "Waiting to start": the student asked for questions, not for a job.
    if (variant === 'quiz' && typeof text === 'string') {
      if (text === STAGE_LABELS.pending) text = 'Preparing your questions'
      else if (text === STAGE_LABELS.generating) text = 'Writing your questions'
    }
    if (elapsed !== null && !waiting) {
      meta = (
        <span aria-hidden="true" className="tabular text-caption font-normal text-fg-3">
          {formatElapsed(elapsed)}
        </span>
      )
    }
    if (showProgress) {
      const percent = job?.progressPercent ?? 0
      progress = (
        <Progress
          aria-label={typeof text === 'string' ? text : 'Progress'}
          className="mt-2.5"
          indeterminate={!job || job.status === 'queued' || percent <= 10 || percent >= 100}
          value={percent}
        />
      )
    }
  }

  return (
    <div aria-live="polite" className={cn('w-full', className)}>
      <div className="flex items-center gap-2.5">
        {icon}
        <p className="min-w-0 flex-1 text-body-strong text-fg">{text}</p>
        {meta}
        {action}
      </div>
      {progress}
    </div>
  )
}
