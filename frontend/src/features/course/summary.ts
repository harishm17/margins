import { formatDueLabel, formatRelative, pluralize } from '@/lib/format'
import { dueBoundary, isReviewDue } from '@/lib/learning/next-step'
import { type MasteryCounts } from '@/lib/mastery'

/** "12 topics, 4 strong, 2 due for review, exam in 3 days". Parts that are zero or unknown are left out. */
export function courseSummary(topicCount: number, counts: MasteryCounts, dueCount: number, exam?: string | null): string {
  const parts = [pluralize(topicCount, 'topic')]
  if (counts.strong > 0) parts.push(`${counts.strong} strong`)
  if (dueCount > 0) parts.push(`${dueCount} due for review`)
  if (exam) parts.push(exam.charAt(0).toLowerCase() + exam.slice(1))
  return parts.join(', ')
}

/** Files the uploader accepts, with the words used when one is refused. */
export const ACCEPTED_EXTENSIONS = ['.pdf', '.docx', '.pptx', '.doc'] as const
export const ACCEPT_ATTRIBUTE = ACCEPTED_EXTENSIONS.join(',')

export type FileProblem = 'type' | 'size' | 'empty'

/** Why a file cannot be uploaded, or null when it can. The server checks again. */
export function fileProblem(file: { name: string; size: number }, maxUploadMb: number): FileProblem | null {
  const dot = file.name.lastIndexOf('.')
  const extension = dot === -1 ? '' : file.name.slice(dot).toLowerCase()
  if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(extension)) return 'type'
  if (file.size === 0) return 'empty'
  if (file.size > maxUploadMb * 1024 * 1024) return 'size'
  return null
}

export function problemMessage(problem: FileProblem, maxUploadMb: number): string {
  if (problem === 'type') return 'Use a PDF, DOCX, PPTX or DOC file.'
  if (problem === 'empty') return 'This file is empty.'
  return `Files can be up to ${maxUploadMb} MB.`
}

/** The upload picker's words ("These files are:", chosen before the files are). They only set a file's starting role (lib/materials/role.ts). */
export const CATEGORY_LABELS: Record<string, string> = {
  lecture_notes: 'Lecture notes',
  sample_exams: 'Past exams',
  book_chapters: 'Book chapters',
  syllabus: 'Syllabus or schedule',
}

/** The sort used by "Needs work": due topics first, then the lowest mastery, not started included. */
export function needsWorkOrder<T extends { mastery: number | null; dueAt: string | null; orderIndex: number }>(
  topics: T[],
  now: number
): T[] {
  const due = (topic: T) => (topic.dueAt && new Date(topic.dueAt).getTime() <= now ? 0 : 1)
  return [...topics].sort((a, b) => {
    if (due(a) !== due(b)) return due(a) - due(b)
    const left = a.mastery ?? -1
    const right = b.mastery ?? -1
    if (left !== right) return left - right
    return a.orderIndex - b.orderIndex
  })
}

/**
 * When a topic is next reviewed: "Due today" (or "Overdue 2d") for anything due by the end of
 * the student's today, otherwise "Next review in 4 days". Null when there is no schedule yet.
 */
export function reviewTiming(dueAt: string | null, now: number, timeZone = 'UTC'): { due: boolean; text: string } | null {
  if (!dueAt) return null
  if (isReviewDue(dueAt, dueBoundary(new Date(now), timeZone))) return { due: true, text: formatDueLabel(dueAt, now) }
  return { due: false, text: `Next review ${formatRelative(dueAt, now)}` }
}

/**
 * The chunk job's stage while pages are read from their images: `reading_images:3/40` (3 of 40 done). Null for any other
 * stage. The stage is plain text in the job row (the AI service writes it), so this is the one place that reads it.
 */
export function imageReadProgress(stage: string | null | undefined): { done: number; total: number } | null {
  const match = /^reading_images:(\d+)\/(\d+)$/.exec(stage ?? '')
  if (!match) return null
  const total = Number(match[2])
  return total > 0 ? { done: Math.min(Number(match[1]), total), total } : null
}

/** "Reading pages from images, 3 of 40". */
export function imageReadLabel(progress: { done: number; total: number }): string {
  return `Reading pages from images, ${progress.done} of ${progress.total}`
}

const MAX_UNREAD_LISTED = 8

/**
 * What a ready file says when some of its pages could not be read from their images (no allowance left, or the read
 * failed), so the student knows those pages are missing or came from the plain text read. Null when none are left out.
 */
export function pagesNotReadNote(pages: number[]): string | null {
  if (pages.length === 0) return null
  const listed = pages.slice(0, MAX_UNREAD_LISTED).join(', ') + (pages.length > MAX_UNREAD_LISTED ? ', ...' : '')
  const noun = pages.length === 1 ? 'Page' : 'Pages'
  return `${noun} ${listed} couldn't be read from ${pages.length === 1 ? 'its image' : 'their images'}. Replace the file to try again.`
}

/** The upload hint's sentence about scans, which depends on whether pages are read from images. */
export function scanHint(readsScans: boolean): string {
  return readsScans
    ? 'Scans and slides saved as pictures are read from their images.'
    : "PDFs need selectable text. Scans can't be read."
}
