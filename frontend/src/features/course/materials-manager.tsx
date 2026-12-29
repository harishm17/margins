'use client'

import { randomUUID } from '@/lib/random-uuid'
import { materialsSummary, type MaterialsCounts } from './materials-summary'
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowSquareOut,
  CheckCircle,
  Tag,
  DotsThree,
  File as FileGeneric,
  FileDoc,
  FilePdf,
  FilePpt,
  Files,
  Trash,
  UploadSimple,
  WarningCircle,
  X,
  XCircle,
} from '@phosphor-icons/react/dist/ssr'
import { PageIntro } from '@/components/shell/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { IconButton } from '@/components/ui/icon-button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { Progress } from '@/components/ui/progress'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Spinner } from '@/components/ui/spinner'
import { toast } from '@/components/ui/toaster'
import { Tooltip } from '@/components/ui/tooltip'
import { stageLabel, useClockSecond, useElapsed } from '@/components/ui/job-status'
import { useJob } from '@/features/jobs/use-job'
import { apiFetch, isApiError } from '@/lib/api/client'
import { track as trackEvent } from '@/lib/analytics/track'
import { estimateWords, readSecondsFor, secondsLeft, type ReadPace, type ReadTimeModel } from '@/lib/jobs/estimate'
import { formatBytes, formatElapsed, pluralize } from '@/lib/format'
import { isMaterialRole, MATERIAL_ROLES, ROLE_LABELS, roleBadgeLabel, roleForCategory, type MaterialRole } from '@/lib/materials/role'
import { materialInProgress } from '@/lib/materials/status'
import { UploadAbortedError, uploadMaterial } from '@/lib/uploads/upload-file'
import { cn } from '@/lib/utils'
import type { MaterialRow } from '@/server/queries/course'
import { useRefreshSoon } from './use-refresh-soon'
import { splitDuplicates, type KnownFile } from './duplicate-files'
import { fetchDeleteImpact, impactSentences, useDeleteImpact, type DeleteImpact } from './delete-impact'
import { replaceNotice } from './replace-notice'
import {
  ACCEPT_ATTRIBUTE,
  CATEGORY_LABELS,
  fileProblem,
  imageReadCount,
  imageReadProgress,
  pagesNotReadNote,
  problemMessage,
} from './summary'
import { useAiStatus, useWaitedFor } from '@/features/ai/ai-status'
import { fillResetTime } from '@/lib/budget/copy'
import { WAITING_FOR_AI_STAGE } from '@/lib/jobs/poll-job'
import { jobFailureMessage } from '@/lib/jobs/failure-message'

type Category = 'lecture_notes' | 'sample_exams' | 'book_chapters' | 'syllabus'

const newUploadKey = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const isCategory = (value: string): value is Category => value in CATEGORY_LABELS

/** One short line under the choice that says what the chosen kind of file is, so "Past exams" is not left to guess. */
const CATEGORY_EXAMPLES: Record<Category, string> = {
  lecture_notes: 'Slides or notes from class.',
  sample_exams: 'Exam papers or practice tests. Margins matches their style.',
  book_chapters: 'Textbook or reading chapters.',
  syllabus: 'Your syllabus or schedule. It is not used to find topics.',
}

const CATEGORY_OPTIONS =(Object.keys(CATEGORY_LABELS) as Category[]).map((value) => ({
  value,
  label: CATEGORY_LABELS[value],
}))

/** A file this browser is sending, or has sent and the server list does not show yet. */
type LocalUpload = {
  key: string
  filename: string
  size: number
  category: Category
  percent: number
  /** When the upload began, for the time shown once the file is being read. */
  startedAt: number
  phase: 'uploading' | 'sent' | 'error'
  error?: string
  /** Chosen here before the upload starts; the server writes the file's row under it before it reads the file. */
  materialId?: string
  /** Its place in the course's file order, sent with the upload (see `nextPosition`). */
  position: number
  /** It was to take the place of an earlier copy, which stays when this one does not arrive. */
  replacing?: boolean
  /** The file uploaded from here to take its place: once that one is ready, this one is gone. */
  replacedBy?: string
  /** The server's list has shown the file since it arrived: once a later list lacks it, the file is gone. */
  listed?: boolean
  abort?: AbortController
}

/**
 * A change to the files that the student should still be able to read after the toast is gone: what happened and what it did to
 * the topics. It stays under the upload area until the next material action (an upload, a delete, a role change) replaces it.
 */
type Notice = { text: string; tone?: 'neutral' | 'warning'; /** Offer the way to the topics that were built from the file. */ reviewTopics?: boolean }

/** A file uploaded from this page to take the place of others. How it stands is read from the course's list, never kept here. */
type Replacement = { materialId: string; filename: string; old: { id: string; filename: string }[]; builtTopics: boolean; impact: DeleteImpact | null }

/** One file to upload; `materialId` and `replaces` when it takes the place of files the course has. */
type Outgoing = { file: File; category?: Category; materialId?: string; replaces?: string[] }

/** How often the list is read again while a file that is ready waits for the copies it replaces to go. */
const REMOVAL_CHECK_MS = 15_000

const EARLIER_COPY_KEPT = ' Your earlier copy is kept.'

function FileIcon({ filename }: { filename: string }) {
  const lower = filename.toLowerCase()
  // A neutral page for anything the app does not read (a refused .txt or .exe), not the Word glyph.
  const Icon = lower.endsWith('.pdf')
    ? FilePdf
    : lower.endsWith('.pptx')
      ? FilePpt
      : lower.endsWith('.docx') || lower.endsWith('.doc')
        ? FileDoc
        : FileGeneric
  return <Icon aria-hidden="true" className="size-5 shrink-0 text-fg-3" />
}

type StatusProps = {
  children: React.ReactNode
  tone?: 'neutral' | 'accent' | 'danger'
  icon: React.ReactNode
  /** A failure that just happened in this browser (an upload refused or broken): announced as an alert. */
  announce?: boolean
  /** Said after the words and never cut: when the column is too narrow for both, the words give way, not this. */
  suffix?: React.ReactNode
}

function StatusText({ children, tone = 'neutral', icon, announce, suffix }: StatusProps) {
  return (
    <span
      role={announce ? 'alert' : undefined}
      className={cn(
        'flex min-w-0 gap-1.5 text-small',
        // A problem is told in full, over as many lines as it needs: "Use a PDF, DOCX, PPTX or DOC file." was cut at "DO...".
        tone === 'danger' ? 'items-start text-danger-soft-fg' : 'items-center',
        tone === 'accent' ? 'text-fg' : tone === 'neutral' ? 'text-fg-2' : null
      )}
    >
      <span className={cn('inline-flex shrink-0', tone === 'danger' && 'mt-0.5')}>{icon}</span>
      <span className={cn('min-w-0', 'break-words')}>{children}</span>
      {suffix ? <span className="shrink-0 whitespace-nowrap text-fg-3">{suffix}</span> : null}
    </span>
  )
}

const READY_ICON = <CheckCircle aria-hidden="true" weight="fill" className="size-4 shrink-0 text-accent" />
const FAILED_ICON = <WarningCircle aria-hidden="true" className="size-4 shrink-0 text-danger" />

// ---------------------------------------------------------------------------------------
// Stages of reading a file

/**
 * What the pipeline really reports: three phases, in this order. It does not report a percentage
 * within a phase, so none is drawn: the student sees which phase the file is in, for how long, and
 * (when enough files have finished to know) how long files usually take.
 */
const PIPELINE = [
  { stage: 'validating', label: 'Checking the file' },
  { stage: 'chunking', label: 'Reading pages' },
  { stage: 'embedding', label: 'Getting your pages ready for study and search' },
] as const

function pipelineIndex(stage: string | null | undefined, jobType?: string): number {
  // Reading pages from images is part of the chunking step: it reports its count in the stage ("reading_images:3/40").
  if (imageReadProgress(stage)) return 1
  const found = PIPELINE.findIndex((item) => item.stage === stage)
  if (found >= 0) return found
  return jobType === 'chunk_material' ? 1 : 0
}

/**
 * The pace of the image read as the student watches it: from the first count seen to the latest change, the pages read
 * and the seconds they took. It starts again after a hold for the AI and on a new count, so the queue, the check and a
 * hold never count. Null until a page has been seen read.
 */
function useReadPace(imageRead: { done: number; total: number } | null, waiting: boolean): ReadPace | null {
  const now = useClockSecond(imageRead !== null && !waiting)
  type Seen = { done: number; at: number }
  const [seen, setSeen] = React.useState<{ total: number; first: Seen; latest: Seen } | null>(null)
  if (imageRead === null || waiting || now === null) {
    if (seen !== null) setSeen(null)
    return null
  }
  if (seen === null || seen.total !== imageRead.total || imageRead.done < seen.latest.done) {
    const first = { done: imageRead.done, at: now }
    setSeen({ total: imageRead.total, first, latest: first })
    return null
  }
  const latest = imageRead.done > seen.latest.done ? { done: imageRead.done, at: now } : seen.latest
  if (latest !== seen.latest) setSeen({ ...seen, latest })
  const pages = latest.done - seen.first.done
  return pages > 0 ? { pages, seconds: latest.at - seen.first.at } : null
}

/**
 * A file being read: the current phase with its position ("step 2 of 3"), three segments for the
 * phases, the time so far and the usual time for a file with this many pages to read from images (or, while those are read,
 * the time left at the pace seen on this file, or at the usual time per page until a page is seen read; before the check has
 * counted them, no figure). The block keeps the height of a finished row's
 * status, so nothing below it moves when the file is ready. While the file's job is held for the AI (`waiting`) there is no
 * time at all: it waits for the reset or for the outage to end, and the label says which.
 */
function PipelineStatus({
  index,
  since,
  imagePages,
  model,
  imageRead,
  label,
  waiting = false,
}: {
  index: number
  since: string | number
  /** Pages the check found will be read from images; null before the check. */
  imagePages: number | null
  /** What finished files took, as a fixed time plus a time per page read from images; null while too few have finished. */
  model: ReadTimeModel | null
  /** Pages read from images so far, when that is the step in progress. */
  imageRead?: { done: number; total: number } | null
  /** Replaces the phase word (waiting for the worker to pick the file up, or reading pages from images with a count). */
  label?: string
  /** The job is held for the AI: no elapsed time and no estimate. */
  waiting?: boolean
}) {
  const ticking = useElapsed(since, !waiting)
  const elapsed = waiting ? null : ticking
  const current = PIPELINE[index]
  const typicalSeconds = !waiting && model && imagePages !== null ? readSecondsFor(model, imagePages) : null
  const pace = useReadPace(imageRead ?? null, waiting)
  const left = imageRead && !waiting ? secondsLeft(imageRead.total - imageRead.done, pace, model) : null
  return (
    <div aria-live="polite" className="min-h-[38px]">
      {/* How far it is (the count and the step) is what the line is for: the phase word is what gives way in a narrow column.
          The comma ends the phase word, so the row's gap reads as the space after it ("Reading pages, step 2 of 3"). */}
      <StatusText icon={<Spinner className="text-accent" />} suffix={`${imageRead && !waiting ? `${imageReadCount(imageRead)}, ` : ''}step ${index + 1} of ${PIPELINE.length}`}>
        {`${label ?? current.label},`}
      </StatusText>
      <div className="mt-0.5 flex h-4 items-center gap-2 text-caption font-normal text-fg-3">
        <span aria-hidden="true" className="flex w-16 shrink-0 gap-0.5">
          {PIPELINE.map((item, position) => (
            <span
              key={item.stage}
              className={cn(
                // Each segment has an edge in the control-border colour, so the ones still to come show against the page.
                'h-[6px] flex-1 rounded-full border',
                position < index
                  ? 'border-accent bg-accent'
                  : position === index
                    ? 'animate-pulse border-accent bg-accent/60'
                    : 'border-control bg-surface-3'
              )}
            />
          ))}
        </span>
        {/* Wraps rather than cuts: the whole line stays readable. */}
        <span className="min-w-0 break-words">
          {elapsed !== null ? <span className="tabular">{formatElapsed(elapsed)}</span> : null}
          {/* Past the usual time, "usually about 10 s" would only be wrong; the file is just taking longer. */}
          {left !== null
            ? `${elapsed !== null ? ', ' : ''}${estimateWords(left)} left`
            : typicalSeconds && (elapsed === null || elapsed <= typicalSeconds)
            ? `${elapsed !== null ? ', ' : ''}usually ${estimateWords(typicalSeconds)}`
            : typicalSeconds
              ? ', taking longer than usual'
              : null}
        </span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------
// Rows

/** What the file is for. Syllabus and past exam files are shown in the accent tone; the word carries the meaning. */
function RoleBadge({ role, category }: { role: MaterialRole; category: string }) {
  return <Badge tone={role === 'syllabus' || role === 'exam' ? 'accent' : 'neutral'}>{roleBadgeLabel(role, category)}</Badge>
}

/**
 * One file. It shows one label for what the file is for. Its role decides how the file is used and the student can change it; while
 * the role is still the content the file started as, the label is the category the student uploaded it under (Lecture notes, Book
 * chapters), so "Content" is only the word for a file that no category names.
 */
function RowShell({
  filename,
  role,
  category,
  size,
  status,
  menu,
  unused,
}: {
  filename: string
  role: MaterialRole
  category: string
  size: number
  status: React.ReactNode
  menu: React.ReactNode
  /** The file will not be used (refused, unreadable, failed): what it would be used as, and its size, mean nothing. */
  unused?: boolean
}) {
  return (
    <tr className="min-h-12 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:gap-x-2 max-md:gap-y-1 max-md:py-3">
      <td className="py-2.5 pr-3 max-md:col-start-1 max-md:row-start-1 max-md:p-0 md:w-full md:max-w-0">
        <div className="flex min-w-0 items-center gap-3">
          <FileIcon filename={filename} />
          <div className="min-w-0">
            <p className="break-words text-body-strong text-fg">{filename}</p>
            {unused ? null : (
              <p className="flex min-w-0 items-center gap-2 text-caption font-normal text-fg-3 md:hidden">
                <span className="break-words">{formatBytes(size)}</span>
                <RoleBadge role={role} category={category} />
              </p>
            )}
          </div>
        </div>
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 max-md:hidden">
        {unused ? <span aria-hidden="true" className="text-fg-3">&ndash;</span> : <RoleBadge role={role} category={category} />}
        {unused ? <span className="sr-only">Not used</span> : null}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 text-small tabular text-fg-2 max-md:hidden">
        {unused ? <span aria-hidden="true" className="text-fg-3">&ndash;</span> : formatBytes(size)}
      </td>
      <td className="min-w-0 px-3 py-2.5 max-md:col-span-2 max-md:row-start-2 max-md:p-0 max-md:pl-8"><div className="md:w-52 @min-[860px]:w-[22rem]">{status}</div></td>
      <td className="py-1.5 pl-3 text-right max-md:col-start-2 max-md:row-start-1 max-md:p-0">{menu}</td>
    </tr>
  )
}

function RowMenu({ filename, children }: { filename: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={`Actions for ${filename}`} icon={<DotsThree weight="bold" />} size="sm" noTooltip />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * A past exam that was read but whose style could not be analysed: say so on its row, with a way
 * to analyze the course's past exams again.
 */
function ExamAnalysisFailed({
  courseId,
  errorCode,
  onRetried,
}: {
  courseId: string
  errorCode: string | null
  onRetried: () => void
}) {
  const { blocked, report } = useAiStatus()
  const [pending, setPending] = React.useState(false)
  const text = fillResetTime(jobFailureMessage(errorCode, 'profile_exam').text)

  async function retry() {
    setPending(true)
    try {
      await apiFetch(`/api/projects/${courseId}/exam-style`, { method: 'POST' })
      onRetried()
    } catch (error) {
      if (isApiError(error)) report(error.code)
      toast.error(isApiError(error) ? error.message : "Couldn't start the analysis. Try again.")
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex min-h-[38px] flex-col items-start gap-1">
      <Tooltip content={text} side="top" align="start">
        <span className="block min-w-0">
          <StatusText icon={FAILED_ICON} tone="danger">
            {"Read, but its exam style couldn't be analyzed"}
          </StatusText>
        </span>
      </Tooltip>
      {blocked ? null : (
        <Button size="sm" variant="link" className="h-auto p-0 text-small" loading={pending} onClick={() => void retry()}>
          Analyze again
        </Button>
      )}
    </div>
  )
}

function ServerRow({
  courseId,
  row,
  earlierCopyKept,
  onDeleted,
  onNotice,
  onReplace,
  readTimeModel,
}: {
  courseId: string
  row: MaterialRow
  /** A file it was uploaded to replace is still in the course. */
  earlierCopyKept: boolean
  /** Called once the file is gone, with how many topics were built from it (for the status that stays after the toast). */
  onDeleted: (topicCount: number) => void
  /** A status line that stays under the upload area after a change made from this row's menu. */
  onNotice: (notice: Notice | null) => void
  /** Opens the file picker to swap this file for a new one instead of deleting it. */
  onReplace: () => void
  readTimeModel: ReadTimeModel | null
}) {
  const router = useRouter()
  const refreshSoon = useRefreshSoon()
  // The role the student just picked shows at once; the server's value takes over once it is saved.
  const [picked, setPicked] = React.useState<{ value: MaterialRole; base: MaterialRole } | null>(null)
  const role = picked && picked.base === row.role ? picked.value : row.role
  const { job: live } = useJob(row.job?.id ?? null, { timeoutMs: 600_000, onSettled: refreshSoon })
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const impact = useDeleteImpact([row.id], confirmOpen)

  const stage = live?.stage ?? row.job?.stage ?? null
  const queued = live?.status === 'queued'
  const unreadNote = pagesNotReadNote(row.pagesNotRead)
  const imageRead = imageReadProgress(stage)
  const until = useWaitedFor()
  // Only a job held for the AI has this stage (the page's own read of the row knows the stage, not the status).
  const waiting = stage === WAITING_FOR_AI_STAGE
  const statusLabel = queued || waiting ? stageLabel(stage, 'queued', undefined, until) : imageRead ? stageLabel(stage) : undefined

  let status: React.ReactNode
  if (row.status === 'uploading') {
    // Sent from another tab or window: this page sees the file arriving, not how far it is.
    status = (
      <div className="flex min-h-[38px] flex-col justify-center">
        <StatusText icon={<Spinner className="text-accent" />}>Uploading</StatusText>
      </div>
    )
  } else if (row.status === 'processing') {
    status = (
      <PipelineStatus
        index={pipelineIndex(stage, row.job?.jobType)}
        since={row.uploadedAt}
        imagePages={row.imagePages}
        model={readTimeModel}
        imageRead={imageRead}
        label={statusLabel}
        waiting={waiting}
      />
    )
  } else if (row.status === 'ready' && row.examAnalysisFailure && role === 'exam') {
    status = <ExamAnalysisFailed courseId={courseId} errorCode={row.examAnalysisFailure.errorCode} onRetried={refreshSoon} />
  } else if (row.status === 'ready') {
    status = (
      // The height of a file being read (two lines), with the word centred in it, so it sits on the row's middle line.
      <div className="flex min-h-[38px] flex-col justify-center">
        <StatusText icon={READY_ICON} tone="accent">Ready</StatusText>
        {unreadNote ? <p className="text-caption font-normal text-fg-3">{unreadNote}</p> : null}
      </div>
    )
  } else if (row.status === 'unusable') {
    const reason = row.notes?.trim() || 'No readable text found'
    status = (
      <Tooltip content={reason} side="top" align="start">
        <span className="block min-w-0">
          <StatusText icon={<XCircle aria-hidden="true" weight="fill" className="size-4 shrink-0 text-danger" />} tone="danger">
            Not usable: {reason}
            {earlierCopyKept ? `${/[.!?]$/.test(reason) ? '' : '.'}${EARLIER_COPY_KEPT}` : null}
          </StatusText>
        </span>
      </Tooltip>
    )
  } else {
    status = (
      <StatusText icon={FAILED_ICON} tone="danger">
        Failed. Remove it and upload again.
        {earlierCopyKept ? EARLIER_COPY_KEPT : null}
      </StatusText>
    )
  }

  async function onDelete() {
    try {
      await apiFetch(`/api/materials/${row.id}`, { method: 'DELETE' })
    } catch {
      toast.error("Couldn't delete the file. Try again.")
      throw new Error('delete failed')
    }
    toast.success('File deleted')
    onDeleted(row.topics.length)
  }

  async function onRole(next: string) {
    if (!isMaterialRole(next) || next === role) return
    setPicked({ value: next, base: row.role })
    onNotice(null)
    try {
      const result = await apiFetch<{ material: { removedSources: number } }>(`/api/materials/${row.id}`, {
        method: 'PATCH',
        json: { role: next },
      })
      const dropped = next === 'syllabus' || next === 'exam'
      // What the new role does, so the line is not just the new name: a syllabus is not read for topics, a past exam sets the
      // style of mock exams.
      const effect = next === 'syllabus' ? " It isn't used to find topics." : next === 'exam' ? ' Mock exams follow its style.' : ''
      const message = dropped
        ? result.material.removedSources > 0
          ? `Marked as ${ROLE_LABELS[next].toLowerCase()}.${effect} Topics no longer use it. Find topics again to update them.`
          : `Marked as ${ROLE_LABELS[next].toLowerCase()}.${effect}`
        : `Marked as ${ROLE_LABELS[next].toLowerCase()}. Find topics again to use it.`
      toast.success(message)
      // The toast goes in a few seconds; what changed for the topics stays under the upload area.
      onNotice({ text: `${row.filename}: ${message}` })
      router.refresh()
    } catch {
      setPicked(null)
      toast.error("Couldn't save the change. Try again.")
    }
  }

  const unused = row.status === 'failed' || row.status === 'unusable'

  return (
    <>
      <RowShell
        filename={row.filename}
        role={role}
        category={row.category}
        size={row.sizeBytes}
        status={status}
        unused={unused}
        menu={
          <RowMenu filename={row.filename}>
            {/* A file still uploading has nothing whole to open yet. */}
            {row.status === 'uploading' ? null : (
              <DropdownMenuItem
                icon={<ArrowSquareOut />}
                onSelect={() => window.open(`/api/materials/${row.id}/file`, '_blank', 'noopener')}
              >
                Open file
              </DropdownMenuItem>
            )}
            {/* A refused or unread file is never used, whatever it is marked as, so its menu offers a replacement instead of a
                role: changing the role of a file nothing reads only left "Marked as syllabus" with the file still refused. */}
            {unused ? (
              <DropdownMenuItem icon={<UploadSimple />} onSelect={onReplace}>
                Replace with another file
              </DropdownMenuItem>
            ) : (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger icon={<Tag />}>Use as</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={role} onValueChange={onRole}>
                  {MATERIAL_ROLES.map((value) => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      {ROLE_LABELS[value]}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem icon={<Trash />} destructive onSelect={() => setConfirmOpen(true)}>
              Delete
            </DropdownMenuItem>
          </RowMenu>
        }
      />
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Delete ${row.filename}?`}
        description="Existing topic content stays. Links to this file from Ask answers and generated content will stop opening."
        confirmLabel="Delete file"
        destructive
        onConfirm={onDelete}
      >
        {impactSentences(impact).length > 0 ? (
          <p className="mb-3 text-small text-fg-2" data-testid="delete-impact">
            {impactSentences(impact).join(' ')}
          </p>
        ) : null}
        {row.topics.length > 0 ? (
          // Optional: look before deleting. The topics open in the course's topic list; nothing here is a required step.
          <details className="group text-small text-fg-2">
            <summary className="inline-flex min-h-6 cursor-pointer list-none items-center gap-1.5 rounded-chip text-accent hover:underline pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
              View affected topics ({row.topics.length})
            </summary>
            <ul className="mt-2 flex flex-col gap-1">
              {row.topics.map((topic) => (
                <li key={topic.id}>
                  <a
                    href={`/courses/${courseId}/topics/${topic.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-6 items-center rounded-chip text-fg underline underline-offset-2 pointer-coarse:min-h-11"
                  >
                    {topic.name}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {/* Deleting is not the only way to change a source: a new copy can take this file's place. */}
        <div className={cn(row.topics.length > 0 && 'mt-3')}>
          <Button
            variant="link"
            className="h-auto px-0 text-small pointer-coarse:min-h-11"
            onClick={() => {
              setConfirmOpen(false)
              onReplace()
            }}
          >
            Replace this file instead
          </Button>
        </div>
      </ConfirmDialog>
    </>
  )
}

function LocalRow({ upload, onDismiss }: { upload: LocalUpload; onDismiss: () => void }) {
  let status: React.ReactNode
  if (upload.phase === 'uploading') {
    status = (
      <div aria-live="polite" className="min-h-[38px]">
        <StatusText icon={<Spinner className="text-accent" />}>
          Uploading <span className="tabular text-fg-3">{upload.percent}%</span>
        </StatusText>
        <Progress aria-label={`Uploading ${upload.filename}`} value={upload.percent} className="mt-1.5 max-w-[200px]" />
      </div>
    )
  } else if (upload.phase === 'sent') {
    status = <PipelineStatus index={0} since={upload.startedAt} imagePages={null} model={null} />
  } else {
    status = (
      <StatusText icon={FAILED_ICON} tone="danger" announce>
        {upload.error}
        {upload.replacing ? EARLIER_COPY_KEPT : null}
      </StatusText>
    )
  }

  return (
    <RowShell
      filename={upload.filename}
      role={roleForCategory(upload.category)}
      category={upload.category}
      size={upload.size}
      status={status}
      unused={upload.phase === 'error'}
      menu={
        upload.phase === 'sent' ? null : (
          <IconButton
            label={upload.phase === 'uploading' ? `Cancel upload of ${upload.filename}` : `Dismiss ${upload.filename}`}
            icon={<X />}
            size="sm"
            onClick={onDismiss}
          />
        )
      }
    />
  )
}

// ---------------------------------------------------------------------------------------
// Manager

type MaterialsManagerProps = {
  courseId: string
  maxUploadMb: number
  materials: MaterialRow[]
  /** "page" draws the title and the empty state; "inline" is the setup guide's step. */
  variant?: 'page' | 'inline'
  /** Shown between the title and the uploader (topic finding banners). */
  banner?: React.ReactNode
  /** Under the title: who made the material, on a sample course. */
  credit?: React.ReactNode
  /** How long a file takes to be read (a fixed time plus a time per megabyte), from finished jobs; null when unknown. */
  readTimeModel?: ReadTimeModel | null
}

/**
 * The uploader and the list of files with their live pipeline status. Used by the Materials
 * page and by step 1 of the setup guide.
 */
export function MaterialsManager({
  courseId,
  maxUploadMb,
  materials,
  variant = 'page',
  banner,
  credit,
  readTimeModel: knownModel = null,
}: MaterialsManagerProps) {
  const router = useRouter()
  const inputRef = React.useRef<HTMLInputElement>(null)
  // The "usually about" model stays what it was when the page first knew it. The server works it out
  // again on every refresh (each upload and each finished file refreshes the page) from the latest
  // finished jobs, and those soon include this batch's own files, whose times include waiting behind
  // the other files of the batch. So the figure moved while the student watched ("about 35 seconds",
  // then 40, then 30). A reload starts again from the server's figure.
  const [readTimeModel, setReadTimeModel] = React.useState(knownModel)
  if (readTimeModel === null && knownModel !== null) setReadTimeModel(knownModel)
  const [chosenCategory, setCategory] = React.useState<Category>('lecture_notes')
  const [dragging, setDragging] = React.useState(false)
  const [uploads, setUploads] = React.useState<LocalUpload[]>([])
  const [said, setSaid] = React.useState<Notice | null>(null)
  const [replacements, setReplacements] = React.useState<Replacement[]>([])
  // One status at a time: the latest material action's. A replacement's is worked out from the list as its file is read.
  const setNotice = React.useCallback((next: Notice | null) => {
    setSaid(next)
    setReplacements([])
  }, [])
  // The file the picker is open for when the student chose "Replace this file instead"; null for a plain upload.
  const replacing = React.useRef<MaterialRow | null>(null)

  // A picker closed without a choice must not leave the next, ordinary pick to be read as a replacement.
  React.useEffect(() => {
    const input = inputRef.current
    const forget = () => {
      replacing.current = null
    }
    input?.addEventListener('cancel', forget)
    return () => input?.removeEventListener('cancel', forget)
  }, [])

  const patchUpload =React.useCallback((key: string, patch: Partial<LocalUpload>) => {
    setUploads((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }, [])
  const removeUpload = React.useCallback((key: string) => {
    setUploads((current) => current.filter((item) => item.key !== key))
  }, [])

  // A sent file the server's list has shown and no longer shows is gone (deleted here or in another tab, or replaced): the row this
  // browser kept for it would otherwise show again as a file still being checked. Only the list says so, never the request that
  // asked for it, so a refused or late delete cannot hide a file that is still there.
  const byId = new Map(materials.map((row) => [row.id, row]))
  const isListed = (item: LocalUpload) => item.materialId !== undefined && byId.has(item.materialId)
  const isGone = (item: LocalUpload) => !isListed(item) && ((item.phase === 'sent' && item.listed === true) || (item.replacedBy !== undefined && byId.get(item.replacedBy)?.status === 'ready'))
  if (uploads.some((item) => isGone(item) || (item.phase === 'sent' && !item.listed && isListed(item)))) {
    setUploads(uploads.filter((item) => !isGone(item)).map((item) => (item.phase === 'sent' && !item.listed && isListed(item) ? { ...item, listed: true } : item)))
  }

  /**
   * Stops a file this browser is sending, or dismisses one that failed. The row is removed on the server as well: it was
   * written when the upload began, and the last bytes may already have landed. Stopping removes it whatever it has become.
   * Dismissing a failure removes it only while it is still an upload in progress, decided by the server under the row's
   * lock: a connection that dropped after the server committed the file (a phone changing networks at 100%) leaves a real
   * file, which stays. A row left uploading by a lost request is cleared by the reaper anyway. When the server has dropped
   * the row already (an upload whose request ends is removed there), the delete finds nothing, which is fine. A sent file is
   * a real file: never removed here.
   */
  function cancelUpload(upload: LocalUpload) {
    upload.abort?.abort()
    removeUpload(upload.key)
    if (upload.phase === 'sent' || !upload.materialId) return
    const onlyIfUploading = upload.phase === 'error' ? '?onlyIfUploading=1' : ''
    void apiFetch(`/api/materials/${upload.materialId}${onlyIfUploading}`, { method: 'DELETE' })
      .catch(() => undefined)
      .finally(() => router.refresh())
  }

  // Files that match one already in the course wait here for the student's choice (cancel, replace, keep both).
  const [duplicates, setDuplicates] = React.useState<{ file: File; matches: KnownFile[] }[] | null>(null)
  const [removeFailedOpen, setRemoveFailedOpen] = React.useState(false)
  // What replacing the repeated files would do to the student's work on the earlier copies (none on one still on its way).
  const duplicateImpact = useDeleteImpact(
    (duplicates ?? []).flatMap((item) => item.matches.map((match) => match.id)).filter((id) => byId.has(id)),
    duplicates !== null
  )

  /** Starts one file; the promise says whether it reached the server (for the count of files uploaded). */
  function startUpload({ file, category = chosenCategory, materialId = randomUUID(), replaces }: Outgoing, position: number): Promise<boolean> {
    const key = newUploadKey()
    const replacing = replaces !== undefined
    const problem = fileProblem(file, maxUploadMb)
    if (problem) {
      setUploads((current) => [
        { key, filename: file.name, size: file.size, category, percent: 0, startedAt: Date.now(), phase: 'error', error: problemMessage(problem, maxUploadMb), position, replacing },
        ...current,
      ])
      return Promise.resolve(false)
    }
    const abort = new AbortController()
    setUploads((current) => [
      { key, filename: file.name, size: file.size, category, percent: 0, startedAt: Date.now(), phase: 'uploading', abort, position, materialId, replacing },
      ...current,
    ])
    return uploadMaterial({
      projectId: courseId,
      category,
      file,
      position,
      id: materialId,
      replaces,
      maxUploadMb,
      signal: abort.signal,
      onProgress: (percent) => patchUpload(key, { percent }),
    })
      .then(() => {
        patchUpload(key, { phase: 'sent', percent: 100 })
        router.refresh()
        return true
      })
      .catch((error: unknown) => {
        if (error instanceof UploadAbortedError) return false
        patchUpload(key, { phase: 'error', error: error instanceof Error ? error.message : 'Upload failed. Try again.' })
        return false
      })
  }

  /** Uploads the files and reports how many arrived (a number only, never a name). */
  function uploadAll(files: Outgoing[]) {
    if (files.length === 0) return
    setNotice(null)
    // The files upload side by side, so each says where in the batch it was chosen, after the files the course has.
    const base = nextPosition()
    void Promise.all(files.map((item, index) => startUpload(item, base + index))).then((results) => {
      const count = results.filter(Boolean).length
      if (count > 0) trackEvent('files_uploaded', { file_count: count })
    })
  }

  /**
   * The one way a file takes the place of others. The upload names them and nothing is deleted here: the server removes them when
   * the new file has been read, so a file that does not arrive or cannot be read leaves the earlier copies as they were. An earlier
   * copy that was itself a replacement still waiting (or one that failed) hands on the files it was to replace.
   */
  function replaceFiles(items: { file: File; matches: KnownFile[]; category?: Category }[]) {
    const started = items.map(({ file, matches, category }) => {
      const ids = new Set(matches.flatMap((match) => [match.id, ...(byId.get(match.id)?.replaces ?? []).filter((id) => byId.has(id))]))
      const old = [...ids].map((id) => ({ id, filename: byId.get(id)?.filename ?? file.name }))
      return { file, category, materialId: randomUUID(), old }
    })
    const replacedBy = new Map(started.flatMap(({ materialId, old }) => old.map(({ id }) => [id, materialId] as const)))
    setUploads((current) => current.map((item) => (item.materialId && replacedBy.has(item.materialId) ? { ...item, replacedBy: replacedBy.get(item.materialId) } : item)))
    uploadAll(started.map(({ old, ...item }) => ({ ...item, replaces: old.map((item) => item.id) })))
    setReplacements(
      started.map(({ file, materialId, old }) => ({ materialId, filename: file.name, old, builtTopics: old.some(({ id }) => (byId.get(id)?.topics.length ?? 0) > 0), impact: null }))
    )
    // The counts are read now: the notes and ideas lose their link to a file when it goes.
    for (const { materialId, old } of started) {
      void Promise.all(old.filter(({ id }) => byId.has(id)).map(({ id }) => fetchDeleteImpact(id))).then((all) => {
        const known = all.filter((item) => item !== null)
        const impact = { notes: known.reduce((sum, item) => sum + item.notes, 0), ideas: known.reduce((sum, item) => sum + item.ideas, 0) }
        setReplacements((current) => current.map((item) => (item.materialId === materialId ? { ...item, impact } : item)))
      })
    }
  }

  /** Everything the course has or is about to have, for noticing a file added twice. */
  function knownFiles(): KnownFile[] {
    const local = visibleUploads
      .flatMap((item) => (item.phase !== 'error' && item.materialId ? [{ id: item.materialId, filename: item.filename, sizeBytes: item.size }] : []))
    // `shownRows` already leaves out the server row of an upload this browser is still showing (live, or failed and not yet
    // dismissed), so that file is counted once. A finished upload's row is a file the course has, and a row another tab or
    // device is uploading is a file it is about to have: both warn.
    return [...shownRows.map((row) => ({ id: row.id, filename: row.filename, sizeBytes: row.sizeBytes })), ...local]
  }

  /**
   * The position a new batch starts at: one past the highest the course has or is sending. Not the number of files: after a
   * file is deleted that would hand out positions old files still hold, and the list would mix the new batch in among them.
   */
  function nextPosition(): number {
    const taken = [...materials.map((row) => row.uploadPosition), ...uploads.filter((item) => item.phase !== 'error').map((item) => item.position)]
    return taken.length ? Math.max(...taken) + 1 : 0
  }

  /** Opens the file picker; with a file given, what is chosen takes that file's place instead of being added. */
  function pickFiles(target: MaterialRow | null = null) {
    replacing.current = target
    if (!inputRef.current) return
    // One file takes another's place; more would be dropped without a word.
    inputRef.current.multiple = target === null
    inputRef.current.click()
  }

  /** "Replace this file instead" and "Replace with another file". */
  function replaceFile(target: MaterialRow, file: File) {
    // A file that was used keeps its kind in the new copy. One that was refused or unread was never used, so the new file
    // takes the kind chosen above the drop area (it may be a different kind of file altogether).
    const used = target.status === 'ready' || materialInProgress(target.status)
    replaceFiles([{ file, matches: [target], category: used && isCategory(target.category) ? target.category : undefined }])
  }

  function addFiles(list: FileList | File[] | null) {
    if (!list) return
    const { fresh, duplicates: same, repeated } = splitDuplicates(Array.from(list), knownFiles())
    if (repeated.length > 0) {
      const names = [...new Set(repeated.map((file) => file.name))]
      toast(`${names.join(', ')} ${names.length === 1 ? 'was' : 'were'} chosen more than once. Only one copy of ${names.length === 1 ? 'it' : 'each'} is used.`)
    }
    // New files go at once; a file that is already here waits until the student says what to do with it.
    uploadAll(fresh.map((file) => ({ file })))
    if (same.length > 0) setDuplicates(same)
  }

  /** Cancel drops the repeated files. Keep both uploads them as new files. Replace puts each in the place of the files it repeats. */
  function resolveDuplicates(choice: 'cancel' | 'keep' | 'replace') {
    const waiting = duplicates ?? []
    setDuplicates(null)
    if (choice === 'keep') uploadAll(waiting.map(({ file }) => ({ file })))
    if (choice === 'replace') replaceFiles(waiting)
  }

  // The server writes a file's row as the upload starts, under the id this browser chose. While its bytes are still arriving the
  // browser's own row stands for it (it knows the progress); once they have landed the server's row takes over.
  const takenOver = (upload: LocalUpload) => {
    const row = upload.materialId ? byId.get(upload.materialId) : undefined
    return row !== undefined && row.status !== 'uploading'
  }
  const visibleUploads = uploads.filter((item) => !takenOver(item))
  const shadowed = new Set(visibleUploads.flatMap((item) => (item.materialId ? [item.materialId] : [])))
  const shownRows = materials.filter((row) => !shadowed.has(row.id))
  // A file keeps its place in the list when the server's row takes over from the one this browser
  // was showing: rows never swap places while a batch finishes, which would shift everything under them.
  const orderedRows: ({ kind: 'local'; upload: LocalUpload } | { kind: 'server'; row: MaterialRow })[] = []
  const placed = new Set<string>()
  for (const upload of uploads) {
    const row = upload.materialId ? byId.get(upload.materialId) : undefined
    if (row) placed.add(row.id)
    if (row && takenOver(upload)) orderedRows.push({ kind: 'server', row })
    else orderedRows.push({ kind: 'local', upload })
  }
  for (const row of materials) if (!placed.has(row.id)) orderedRows.push({ kind: 'server', row })
  const empty = orderedRows.length === 0
  // Every row the list shows is counted once: a file this browser is sending is its local row, not also the server's.
  const counts: MaterialsCounts = {
    ready: shownRows.filter((row) => row.status === 'ready').length,
    working:
      visibleUploads.filter((item) => item.phase !== 'error').length + shownRows.filter((row) => materialInProgress(row.status)).length,
    needsAttention:
      visibleUploads.filter((item) => item.phase === 'error').length +
      shownRows.filter((row) => row.status !== 'ready' && !materialInProgress(row.status)).length,
  }
  // How each replacement stands, from the list alone: "replaced" is said once the earlier copies are out of it. One that was
  // cancelled or did not arrive is left out; its own row says so.
  const replaceStatus = replaceNotice(
    replacements.flatMap((item) => {
      const row = byId.get(item.materialId)
      const upload = uploads.find((other) => other.materialId === item.materialId)
      if (!row && (!upload || upload.phase === 'error')) return []
      const failed = row !== undefined && row.status !== 'ready' && !materialInProgress(row.status)
      const gone = !item.old.some(({ id }) => byId.has(id))
      const state = failed ? ('kept' as const) : row?.status !== 'ready' ? ('reading' as const) : gone ? ('replaced' as const) : ('read' as const)
      return [{ ...item, old: item.old.map((file) => file.filename), state }]
    })
  )
  // A new file that is ready next to the copies it replaces: nothing is being read, so nothing else asks for the list again.
  const waitsForRemoval = replacements.some((item) => byId.get(item.materialId)?.status === 'ready' && item.old.some(({ id }) => byId.has(id)))
  React.useEffect(() => {
    if (!waitsForRemoval) return
    const timer = setInterval(() => router.refresh(), REMOVAL_CHECK_MS)
    return () => clearInterval(timer)
  }, [waitsForRemoval, router])
  const notice: Notice | null = said ?? replaceStatus
  const inline = variant === 'inline'
  const failedRows = shownRows.filter((row) => row.status !== 'ready' && !materialInProgress(row.status))
  const failedUploads = visibleUploads.filter((item) => item.phase === 'error')

  // A refused or broken upload in this browser was never stored, so clearing it only dismisses it; "Remove" is for files that are on
  // the server. A mix says "Dismiss", the milder word, and the dialog says which of the two happens to which.
  const problemCount = failedUploads.length + failedRows.length
  const dismissOnly = failedRows.length === 0
  const problemAction = dismissOnly
    ? `Dismiss ${failedUploads.length === 1 ? 'failed upload' : 'failed uploads'}`
    : failedUploads.length === 0
      ? `Remove ${failedRows.length === 1 ? 'failed file' : pluralize(failedRows.length, 'failed file')}`
      : `Dismiss ${pluralize(problemCount, 'failed upload')}`

  async function removeFailed() {
    for (const item of failedUploads) removeUpload(item.key)
    const results = await Promise.allSettled(failedRows.map((row) => apiFetch(`/api/materials/${row.id}`, { method: 'DELETE' })))
    router.refresh()
    if (results.some((result) => result.status === 'rejected')) {
      toast.error("Couldn't remove every file. Try again, or delete them from their menus.")
      throw new Error('remove failed')
    }
    toast.success(dismissOnly ? 'Failed uploads dismissed' : 'Files with problems removed')
  }

  return (
    <div className={cn(!inline && 'flex flex-col gap-6')}>
      {/* No Upload button in the header: the drop zone under it is the one way in, with its own
          "browse" button and the "These are:" choice that an upload needs. */}
      {inline ? null : (
        <PageIntro
          className="mb-0"
          title="Materials"
          description="Lecture notes, a syllabus, past exams and book chapters for this course."
        />
      )}
      {credit}
      <div
        onDragEnter={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragOver={(event) => {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setDragging(true)
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          addFiles(event.dataTransfer.files)
        }}
        className={cn(
          'flex min-h-[120px] flex-col items-center justify-center gap-2.5 rounded-card border border-dashed px-4 py-5 text-center',
          'transition-[border-color,background-color] duration-120',
          dragging ? 'border-accent bg-accent-soft' : 'border-border-strong bg-surface',
          inline && 'mt-4'
        )}
      >
        {/* What the files are comes first: it is the answer the upload needs, and a student who has already picked files
            would otherwise find it after the button they just used. A default is selected, so nothing has to be chosen. */}
        <div className="flex max-w-full flex-col items-center gap-1.5">
          <div className="flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-2">
            <span id={`category-label-${variant}`} className="text-small font-medium text-fg">
              These files are:
            </span>
            <SegmentedControl
              aria-labelledby={`category-label-${variant}`}
              options={CATEGORY_OPTIONS}
              value={chosenCategory}
              onValueChange={setCategory}
              className="min-w-0 flex-wrap justify-center overflow-visible max-sm:grid max-sm:w-auto max-sm:grid-cols-[auto_auto] max-[389px]:grid-cols-1"
            />
          </div>
          <p className="text-caption font-normal text-fg-3" aria-live="polite">
            {CATEGORY_EXAMPLES[chosenCategory]}
          </p>
        </div>
        {/* Nothing can be dropped on a phone: there it is one button, "Choose files". */}
        <p className="flex flex-wrap items-center justify-center gap-x-1.5 text-body-strong text-fg max-sm:hidden">
          <UploadSimple aria-hidden="true" className="size-5 text-fg-3" />
          Drop files here or
          <Button variant="link" className="h-auto px-0 text-body-strong" onClick={() => pickFiles()}>
            browse
          </Button>
        </p>
        <Button variant="secondary" icon={<UploadSimple />} className="sm:hidden" onClick={() => pickFiles()}>
          Choose files
        </Button>
        <p className="max-w-measure text-small text-fg-2">
          PDF, DOCX, PPTX or DOC, up to {maxUploadMb} MB each. Scans and slides saved as pictures are read from their images.
        </p>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT_ATTRIBUTE}
          className="sr-only"
          tabIndex={-1}
          aria-label="Choose files to upload"
          onChange={(event) => {
            const target = replacing.current
            replacing.current = null
            const picked = event.target.files
            if (target && picked && picked.length > 0) replaceFile(target, picked[0])
            else addFiles(picked)
            event.target.value = ''
          }}
        />
      </div>

      {empty ? (
        inline ? null : (
          <EmptyState className="py-8" icon={<Files />} title="No materials yet">
            Start with your lecture notes, then add past exams if you have them.
          </EmptyState>
        )
      ) : (
        <div className={cn('@container', inline && 'mt-4')}>
          {/* Column widths that don't depend on the status: the status changes while a file is read
              ("Reading pages, step 2 of 3, 12s, usually about 35 seconds", then "Ready") and used to
              resize every column and widen the table past the drop zone. The status has a fixed
              width (RowShell; wider when the table has room), the name takes what is left and wraps (w-full with max-w-0), and
              the short columns fit their words. Not table-fixed: in the setup guide's narrower column
              fixed widths left the name no room. */}
          <table className="w-full text-left max-md:block">
            <thead className="max-md:hidden">
              <tr className="border-b border-border text-caption text-fg-3">
                <th scope="col" className="py-2 pr-3 font-medium">Name</th>
                <th scope="col" className="whitespace-nowrap px-3 py-2 font-medium">Used as</th>
                <th scope="col" className="whitespace-nowrap px-3 py-2 font-medium">Size</th>
                <th scope="col" className="whitespace-nowrap px-3 py-2 font-medium">Status</th>
                <th scope="col" className="w-10 py-2 pl-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="max-md:block [&>tr+tr]:border-t [&>tr+tr]:border-border">
              {orderedRows.map((item) =>
                item.kind === 'local' ? (
                  <LocalRow key={item.upload.key} upload={item.upload} onDismiss={() => cancelUpload(item.upload)} />
                ) : (
                  <ServerRow
                    key={item.row.id}
                    courseId={courseId}
                    row={item.row}
                    earlierCopyKept={item.row.replaces.some((id) => byId.has(id))}
                    readTimeModel={readTimeModel}
                    onNotice={setNotice}
                    onReplace={() => pickFiles(item.row)}
                    onDeleted={(topicCount) => {
                      setNotice({
                        text: `Deleted ${item.row.filename}. Existing topics keep their content${
                          topicCount > 0 ? `, but ${pluralize(topicCount, 'topic')} can no longer open links to it` : ''
                        }.`,
                        reviewTopics: topicCount > 0,
                      })
                      router.refresh()
                    }}
                  />
                )
              )}
            </tbody>
          </table>
          {counts.needsAttention > 0 ? (
            // A file that cannot be used is a problem to fix, so the line is an alert with the way to fix it, not grey small print.
            <InlineAlert
              tone="danger"
              className="mt-3"
              action={
                <Button size="sm" onClick={() => setRemoveFailedOpen(true)}>
                  {problemAction}
                </Button>
              }
            >
              <span aria-live="polite">{materialsSummary(counts)}</span>
            </InlineAlert>
          ) : (
            <p className="mt-3 min-h-5 text-small text-fg-2" aria-live="polite">
              {materialsSummary(counts)}
            </p>
          )}
        </div>
      )}

      {/* Under the file list, not above the upload area: the status of the last change and the topic-finding banner come and
          go as files are read, and above the list they pushed the rows down each time. */}
      {notice ? (
        <InlineAlert tone={notice.tone ?? 'neutral'} data-testid="materials-notice">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{notice.text}</span>
            {notice.reviewTopics ? (
              <Link href={`/courses/${courseId}/topics?edit=1`} className="rounded-chip font-medium text-accent underline-offset-[3px] hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">
                Check topics
              </Link>
            ) : null}
          </span>
        </InlineAlert>
      ) : null}
      {banner}

      <ConfirmDialog
        open={removeFailedOpen}
        onOpenChange={setRemoveFailedOpen}
        title={dismissOnly ? 'Dismiss the failed uploads?' : 'Remove the files with problems?'}
        description={
          dismissOnly
            ? 'These files were refused or did not arrive, so nothing was saved. The files that were read are not touched.'
            : failedUploads.length === 0
              ? 'These files could not be read, so they are not used for your topics. They are deleted from the course. The files that were read are not touched.'
              : 'Files that did not arrive are dismissed. Files that could not be read are deleted from the course. The files that were read are not touched.'
        }
        confirmLabel={problemAction}
        destructive
        onConfirm={removeFailed}
      />

      <Dialog open={duplicates !== null} onOpenChange={(open) => (open ? undefined : resolveDuplicates('cancel'))}>
        <DialogContent size="sm" hideClose>
          <DialogHeader className="mb-0 pr-0">
            <DialogTitle>{(duplicates?.length ?? 0) === 1 ? 'This file is already here' : 'These files are already here'}</DialogTitle>
            <DialogDescription>
              The name and size match a file in this course. Adding it again would read it a second time and ask for another topic review.
            </DialogDescription>
          </DialogHeader>
          {impactSentences(duplicateImpact).length > 0 ? (
            <p className="mt-3 text-small text-fg-2" data-testid="duplicate-impact">
              Replace removes the earlier copy once the new one has been read. {impactSentences(duplicateImpact).join(' ')}
            </p>
          ) : null}
          <ul className="mt-4 flex flex-col gap-1 text-small text-fg" data-testid="duplicate-files">
            {(duplicates ?? []).map((item, index) => (
              <li key={`${item.file.name}-${index}`} className="flex min-w-0 items-center gap-2">
                <FileIcon filename={item.file.name} />
                <span className="min-w-0 flex-1 break-words">{item.file.name}</span>
                <span className="shrink-0 tabular text-fg-3">{formatBytes(item.file.size)}</span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="secondary" onClick={() => resolveDuplicates('cancel')}>
              Cancel
            </Button>
            <Button variant="secondary" onClick={() => resolveDuplicates('keep')}>
              Keep both
            </Button>
            <Button variant="primary" onClick={() => resolveDuplicates('replace')}>
              Replace
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
