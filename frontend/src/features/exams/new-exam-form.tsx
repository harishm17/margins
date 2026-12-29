'use client'

import { usePolling } from '@/lib/hooks/use-polling'
import { bringIntoView, studentStays } from '@/lib/hooks/use-focus'
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CaretDown } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { Checkbox } from '@/components/ui/checkbox'
import { InlineAlert } from '@/components/ui/inline-alert'
import { Input } from '@/components/ui/input'
import { JobStatus } from '@/components/ui/job-status'
import { MasteryIndicator } from '@/components/ui/mastery-indicator'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Skeleton, SkeletonText } from '@/components/ui/skeleton'
import { apiFetch, isApiError } from '@/lib/api/client'
import { AiBlockedNote, useAiStatus } from '@/features/ai/ai-status'
import { useJob } from '@/features/jobs/use-job'
import { aiMessage, isKnownAiCode, type AiMessage } from '@/lib/ai/messages'
import { fillResetTime } from '@/lib/budget/copy'
import type { ExamStyleState } from '@/lib/exams/style-state'
import { jobFailureMessage } from '@/lib/jobs/failure-message'
import { pollFailureMessage, type PollResult } from '@/lib/jobs/poll-job'
import { cn } from '@/lib/utils'
import { examShortfallNotes } from './exam-shortfall'
import {
  DEFAULT_EXAM_CONFIG,
  DIFFICULTIES,
  QUESTION_COUNTS,
  QUESTION_MIXES,
  TIME_LIMITS,
  coverageNote,
  difficultyLabel,
  examSummary,
  formatMinutes,
  unstartedNote,
  type Difficulty,
  type QuestionMix,
} from './exam-options'

export type ExamTopicChoice = { id: string; name: string; mastery: number | null; /** Pages are linked to it, so questions can be written from it. */ hasPages: boolean }

type Props = {
  courseId: string
  topics: ExamTopicChoice[]
  /** Topics to tick at first: due for review or not yet strong. */
  preselected: string[]
  /** An exam being written already, found on the server after a refresh. */
  activeJob: { id: string; startedAt: string } | null
  /** Whether the course's past exams have a style to match, and if not, why. */
  examStyle: ExamStyleState
  /** The time limit and number of questions to start with (a link from the plan sets them); both stay changeable. */
  initial?: { durationMinutes: number; totalQuestions: number }
}

/**
 * The form's states. A failure goes back to the form with every choice kept, says why, and offers
 * Try again when that may help; it never keeps the "writing" wait on screen.
 */
type Phase =
  | { kind: 'idle' }
  | { kind: 'writing'; jobId: string; startedAt: string }
  | { kind: 'failed'; message: AiMessage }

const FAILED_TITLE = "Your exam couldn't be written"

/** What a finished poll that did not complete says. */
function failureFromPoll(result: PollResult): AiMessage {
  const job = result.job
  if (job?.status === 'failed') {
    const message = jobFailureMessage(job.errorCode, 'generate_exam')
    // On a failed job, `retryable` says whether starting again may help.
    return { ...message, retry: job.retryable ?? message.retry }
  }
  return { ...aiMessage(null), text: pollFailureMessage(result, 'The exam could not be written. Try again.') }
}

/** What a refused or failed start says. */
function failureFromRequest(caught: unknown): AiMessage {
  if (isApiError(caught) && isKnownAiCode(caught.code)) return aiMessage(caught.code)
  return { ...aiMessage(null), text: isApiError(caught) ? caught.message : 'Could not start your exam. Try again.' }
}

// Exams can take a couple of minutes to write.
const EXAM_JOB_TIMEOUT_MS = 300_000

function SectionLabel({ id, children, hint }: { id: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div>
      <h2 id={id} className="text-small font-medium text-fg">
        {children}
      </h2>
      {hint ? <p className="mt-0.5 text-small font-normal text-fg-2">{hint}</p> : null}
    </div>
  )
}

/** The mock exam form, then the "Writing your exam" wait, then the lobby of the new exam. */
export function NewExamForm({ courseId, topics, preselected, activeJob, examStyle, initial }: Props) {
  const router = useRouter()
  const [selected, setSelected] = React.useState<Set<string>>(() => new Set(preselected))
  const [totalQuestions, setTotalQuestions] = React.useState<number>(initial?.totalQuestions ?? DEFAULT_EXAM_CONFIG.totalQuestions)
  const [durationMinutes, setDurationMinutes] = React.useState<number>(initial?.durationMinutes ?? DEFAULT_EXAM_CONFIG.durationMinutes)
  const [difficulty, setDifficulty] = React.useState<Difficulty>(DEFAULT_EXAM_CONFIG.difficultyLevel)
  const [mix, setMix] = React.useState<QuestionMix>(DEFAULT_EXAM_CONFIG.mix)
  const [matchPastExams, setMatchPastExams] = React.useState(true)
  const [name, setName] = React.useState('')
  // One recommended exam is the default: pick topics and create. The size, time, difficulty, mix and name are behind one button.
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const settingsId = React.useId()
  const [phase, setPhase] = React.useState<Phase>(() =>
    activeJob ? { kind: 'writing', jobId: activeJob.id, startedAt: activeJob.startedAt } : { kind: 'idle' }
  )
  const [submitting, setSubmitting] = React.useState(false)
  const { blocked, report } = useAiStatus()
  const failureRef = React.useRef<HTMLDivElement>(null)
  // How many questions this page asked for (not known for a job picked up again after a reload).
  const askedRef = React.useRef<number | null>(null)

  const fail = React.useCallback((message: AiMessage) => {
    setPhase({ kind: 'failed', message })
  }, [])

  // A failure shows at the top of the form: bring it into view for a student who is still waiting for what they asked. It can
  // come minutes later; the alert says it to one who has moved on.
  const staysRef = React.useRef<(() => boolean) | null>(null)
  React.useEffect(() => {
    if (phase.kind === 'failed' && staysRef.current?.()) bringIntoView(failureRef.current)
  }, [phase])

  const { job, timedOut } = useJob(phase.kind === 'writing' ? phase.jobId : null, {
    timeoutMs: EXAM_JOB_TIMEOUT_MS,
    onSettled: (result) => {
      if (result.state === 'completed') {
        // The exam is not always the one asked for: the student is told before the exam opens, and the note stays up a while.
        for (const note of examShortfallNotes(result.job?.resultData, askedRef.current)) toast(note, { duration: 12_000 })
        const examId = result.job?.resultData?.exam_id
        router.push(typeof examId === 'string' ? `/courses/${courseId}/exams/${examId}` : `/courses/${courseId}/exams`)
      } else if (result.state === 'failed') {
        report(result.job?.errorCode)
        fail(failureFromPoll(result))
      }
    },
  })

  // A ticked topic with no pages is left out of the exam, so only the others count toward being able to create one.
  const ticked = topics.filter((topic) => selected.has(topic.id))
  const withoutPages = ticked.filter((topic) => !topic.hasPages).length
  const coverable = ticked.length - withoutPages
  const coverage = coverageNote(ticked.length, withoutPages)
  const unstarted = unstartedNote(coverable, ticked.filter((topic) => topic.hasPages && topic.mastery === null).length)
  const canCreate = coverable > 0
  const matchStyle = examStyle.kind === 'ready' && matchPastExams

  const toggle = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })

  async function create() {
    setSubmitting(true)
    staysRef.current = studentStays()
    askedRef.current = totalQuestions
    try {
      const result = await apiFetch<{ jobId: string }>(`/api/projects/${courseId}/generate-exam`, {
        method: 'POST',
        json: {
          topicIds: topics.filter((topic) => selected.has(topic.id)).map((topic) => topic.id),
          totalQuestions,
          durationMinutes,
          difficultyLevel: difficulty,
          questionTypeDistribution: QUESTION_MIXES[mix].distribution,
          ...(matchStyle ? { matchPastExams: true } : {}),
          ...(name.trim() ? { name: name.trim() } : {}),
        },
      })
      setPhase({ kind: 'writing', jobId: result.jobId, startedAt: new Date().toISOString() })
    } catch (caught) {
      if (isApiError(caught)) report(caught.code)
      fail(failureFromRequest(caught))
    } finally {
      setSubmitting(false)
    }
  }

  if (phase.kind === 'writing') {
    return (
      <div aria-live="polite">
        <div className="rounded-card border border-border bg-surface p-5">
          <JobStatus job={job} label="Writing your exam" since={phase.startedAt} timedOut={timedOut} />
          <p className="mt-3 text-small text-fg-2">
            This takes a few minutes. You can leave this page and come back, your exam will be in the list.
          </p>
        </div>
        <div aria-hidden="true" className="mt-6 flex flex-col gap-4 rounded-card border border-border p-5">
          <Skeleton className="h-6 w-56 rounded-chip" />
          <div className="flex gap-2">
            <Skeleton className="h-5 w-24 rounded-chip" />
            <Skeleton className="h-5 w-20 rounded-chip" />
            <Skeleton className="h-5 w-16 rounded-chip" />
          </div>
          <SkeletonText lines={3} />
        </div>
        <div className="mt-6">
          <Button asChild variant="link">
            <Link href={`/courses/${courseId}/exams`}>Back to mock exams</Link>
          </Button>
        </div>
      </div>
    )
  }

    const distribution = QUESTION_MIXES[mix].distribution
  const failure = phase.kind === 'failed' ? phase.message : null

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (canCreate && !submitting && !blocked) void create()
      }}
      className="flex flex-col gap-8"
    >
      {failure ? (
        <div ref={failureRef}>
          <InlineAlert
            tone={failure.tone === 'neutral' ? 'warning' : failure.tone}
            title={FAILED_TITLE}
            action={
              failure.retry && !blocked ? (
                <Button type="button" size="sm" variant="secondary" loading={submitting} onClick={() => void create()}>
                  Try again
                </Button>
              ) : undefined
            }
          >
            {fillResetTime(failure.text)}
          </InlineAlert>
        </div>
      ) : null}

      <section aria-labelledby="exam-topics" className="flex flex-col gap-3">
        <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1">
          <h2 id="exam-topics" className="text-small font-medium text-fg">
            Topics
          </h2>
          <p className="col-span-2 row-start-2 max-w-measure text-small text-fg-2">
            Topics that are due for review, or that you do not know well yet, are already selected. A topic needs source pages to be covered.
          </p>
          <div className="-mr-2.5 flex shrink-0 items-center gap-1">
            {/* Neither greys out: a button that disables and re-enables swapped which of the two looked live. */}
            <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set(topics.map((t) => t.id)))}>
              Select all
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
          </div>
        </div>
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {topics.map((topic) => {
            const checked = selected.has(topic.id)
            return (
              <li key={topic.id}>
                <label
                  className={cn(
                    'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-control border px-3 py-2 text-body text-fg',
                    'transition-colors duration-120 hover:bg-surface-2',
                    checked ? 'border-accent bg-accent-soft hover:bg-accent-soft' : 'border-control bg-surface'
                  )}
                >
                  <Checkbox checked={checked} onCheckedChange={(value) => toggle(topic.id, value === true)} className="mt-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block leading-snug">{topic.name}</span>
                    {topic.hasPages ? null : (
                      <span className="block text-caption font-normal text-warning-soft-fg">
                        Add source pages to include.{' '}
                        <Link href={`/courses/${courseId}/topics?edit=1`} className="underline underline-offset-2">
                          Edit topics
                        </Link>
                      </span>
                    )}
                  </span>
                  <MasteryIndicator mastery={topic.mastery} className="shrink-0" />
                </label>
              </li>
            )
          })}
        </ul>
      </section>

      <section aria-labelledby="exam-preset" className="flex flex-col gap-2">
        <SectionLabel id="exam-preset">Your exam</SectionLabel>
        <p className="text-body text-fg" data-testid="exam-preset">
          {examSummary({ questionCount: totalQuestions, durationMinutes, difficulty })}, {QUESTION_MIXES[mix].label.toLowerCase()} mix
          {matchStyle ? ', in the style of your past exams' : ''}
        </p>
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2.5"
            aria-expanded={settingsOpen}
            aria-controls={settingsId}
            onClick={() => setSettingsOpen((current) => !current)}
          >
            <span className="inline-flex items-center gap-1">
              Change settings
              <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', settingsOpen && 'rotate-180')} />
            </span>
          </Button>
        </div>
      </section>

      <div id={settingsId} hidden={!settingsOpen} className="flex flex-col gap-8">
      <section aria-labelledby="exam-questions" className="flex flex-col gap-2">
        <SectionLabel id="exam-questions">Questions</SectionLabel>
        <SegmentedControl
          aria-labelledby="exam-questions"
          value={String(totalQuestions)}
          onValueChange={(value) => setTotalQuestions(Number(value))}
          options={QUESTION_COUNTS.map((count) => ({ value: String(count), label: String(count) }))}
          className="self-start max-sm:flex-wrap"
        />
      </section>

      <section aria-labelledby="exam-time" className="flex flex-col gap-2">
        <SectionLabel id="exam-time">Time limit</SectionLabel>
        <SegmentedControl
          aria-labelledby="exam-time"
          value={String(durationMinutes)}
          onValueChange={(value) => setDurationMinutes(Number(value))}
          options={TIME_LIMITS.map((minutes) => ({ value: String(minutes), label: formatMinutes(minutes) }))}
          className="self-start max-sm:flex-wrap"
        />
      </section>

      <section aria-labelledby="exam-difficulty" className="flex flex-col gap-2">
        <SectionLabel id="exam-difficulty">Difficulty</SectionLabel>
        <SegmentedControl
          aria-labelledby="exam-difficulty"
          value={difficulty}
          onValueChange={setDifficulty}
          options={DIFFICULTIES.map((level) => ({ value: level, label: difficultyLabel(level) }))}
          className="self-start"
        />
      </section>

      <section aria-labelledby="exam-mix" className="flex flex-col gap-2">
        <SectionLabel
          id="exam-mix"
          hint={`${distribution.multiple_choice}% multiple choice, ${distribution.short_answer}% short answer, ${distribution.numerical}% numerical.`}
        >
          Question mix
        </SectionLabel>
        <SegmentedControl
          aria-labelledby="exam-mix"
          value={mix}
          onValueChange={setMix}
          options={(Object.keys(QUESTION_MIXES) as QuestionMix[]).map((key) => ({ value: key, label: QUESTION_MIXES[key].label }))}
          className="self-start"
        />
      </section>

      {examStyle.kind === 'ready' ? (
        <section aria-labelledby="exam-style" className="flex flex-col gap-2">
          <SectionLabel id="exam-style">Style</SectionLabel>
          <label
            className={cn(
              'flex min-h-11 cursor-pointer items-start gap-2.5 rounded-control border px-3 py-2.5 text-body text-fg',
              'transition-colors duration-120 hover:bg-surface-2',
              matchPastExams ? 'border-accent bg-accent-soft hover:bg-accent-soft' : 'border-control bg-surface'
            )}
          >
            <Checkbox
              checked={matchPastExams}
              onCheckedChange={(value) => setMatchPastExams(value === true)}
              className="mt-0.5"
            />
            <span className="min-w-0 flex-1">
              <span className="block">Match my past exams</span>
              <span className="mt-0.5 block text-caption font-normal text-fg-3">
                Questions follow the wording and answer length of the exams you uploaded. The question mix stays as you set it above.
              </span>
            </span>
          </label>
        </section>
      ) : examStyle.kind !== 'none' ? (
        <ExamStyleStatus courseId={courseId} state={examStyle} />
      ) : null}

        <section aria-labelledby="exam-name" className="flex flex-col gap-2">
          <SectionLabel id="exam-name" hint="Optional. If you leave it empty, the name is “Mock exam” and today's date.">
            Name
          </SectionLabel>
          <Input
            aria-labelledby="exam-name"
            value={name}
            maxLength={80}
            placeholder="e.g. Midterm practice"
            onChange={(event) => setName(event.target.value)}
            containerClassName="max-w-sm"
          />
        </section>
      </div>

      {/* On a phone the summary and Create exam stay in view above the tab bar, so opening the settings never pushes them off screen. */}
      <div className="flex flex-col gap-3 border-t border-border pt-6 max-sm:sticky max-sm:bottom-(--tabbar-height,0px) max-sm:z-sticky max-sm:-mx-4 max-sm:bg-surface max-sm:px-4 max-sm:py-3">
        <p className="text-small text-fg-2 empty:hidden" data-testid="exam-footer-summary">
          <span className="sm:hidden">{examSummary({ questionCount: totalQuestions, durationMinutes, difficulty })}. </span>
          {coverage}
          {coverage && unstarted ? `. ${unstarted}` : ''}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={submitting}
            disabled={!canCreate || !!blocked}
            disabledReason={!canCreate ? (ticked.length === 0 ? 'Pick at least one topic first.' : 'Add source pages to a topic first, or select one that has pages.') : 'AI is unavailable right now.'}
          >
            Create exam
          </Button>
          <Button asChild variant="ghost" size="lg">
            <Link href={`/courses/${courseId}/exams`}>Cancel</Link>
          </Button>
          {!canCreate ? (
            <span className="text-small text-fg-2">
              {ticked.length === 0 ? 'Pick at least one topic.' : 'None of the selected topics has source pages yet.'}
            </span>
          ) : null}
        </div>
        <AiBlockedNote />
      </div>
    </form>
  )
}

const STYLE_COPY: Record<Exclude<ExamStyleState['kind'], 'ready' | 'none'>, { title: string; text: string }> = {
  analysing: {
    title: 'Your past exams are being analyzed',
    text: 'Matching their style will be an option here once that is done, usually within a minute.',
  },
  failed: { title: "We couldn't analyze your past exams", text: '' },
  unavailable: {
    title: 'No exam style found',
    text: "We couldn't find a style to match in the past exams you uploaded. Questions will use the default style.",
  },
}

/** The Style section when there is no style to match yet: why, and a way to analyze again. */
function ExamStyleStatus({ courseId, state }: { courseId: string; state: ExamStyleState }) {
  const router = useRouter()
  const { blocked, report } = useAiStatus()
  const [starting, setStarting] = React.useState(false)
  const [startError, setStartError] = React.useState<string | null>(null)
  const kind = state.kind as keyof typeof STYLE_COPY
  const copy = STYLE_COPY[kind]

  // While analysing, look again every few seconds (for about three minutes).
  usePolling(() => router.refresh(), { active: kind === 'analysing', intervalMs: 10_000, maxPolls: 18 })

  async function retry() {
    setStarting(true)
    setStartError(null)
    try {
      await apiFetch(`/api/projects/${courseId}/exam-style`, { method: 'POST' })
      router.refresh()
    } catch (caught) {
      if (isApiError(caught)) report(caught.code)
      setStartError(failureFromRequest(caught).text)
    } finally {
      setStarting(false)
    }
  }

  const text =
    kind === 'failed' ? jobFailureMessage(state.errorCode, 'profile_exam').text : copy.text
  return (
    <section aria-labelledby="exam-style" className="flex flex-col gap-2">
      <SectionLabel id="exam-style">Style</SectionLabel>
      <InlineAlert
        tone={kind === 'failed' ? 'warning' : 'neutral'}
        title={copy.title}
        action={
          kind === 'analysing' ? undefined : (
            <Button type="button" size="sm" variant="secondary" loading={starting} disabled={!!blocked} onClick={() => void retry()}>
              Analyze again
            </Button>
          )
        }
      >
        {fillResetTime(startError ?? text)}
      </InlineAlert>
    </section>
  )
}
