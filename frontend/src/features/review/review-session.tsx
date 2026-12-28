'use client'

import { asTitle } from '@/lib/format'
import { pointerText, pointersNotShown } from '@/lib/topics/sources'
import * as React from 'react'
import Link from 'next/link'
import { ArrowRight, ArrowsClockwise, CaretDown, CheckCircle } from '@phosphor-icons/react/dist/ssr'
import { CheckAnswerButton, isPickedQuestion } from '@/components/learning/check-answer-button'
import { Note } from '@/components/learning/note'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { InlineAlert } from '@/components/ui/inline-alert'
import { sheet } from '@/components/ui/margin-sheet'
import { Progress } from '@/components/ui/progress'
import { QuestionRenderer } from '@/components/ui/question-renderer'
import { Spinner } from '@/components/ui/spinner'
import { itemMinutes, SHORT_SESSION_NAME } from '@/lib/learning/short-session'
import { IdeaHistory } from './idea-history'
import { useStartShortSession } from '@/features/home/short-session-card'
import { ConfidenceRow, optionCountOf, ThinkingBox } from '@/features/topic/quiz-confidence'
import { ReviewList as ResultList, type ReviewEntry } from '@/features/topic/quiz-review-list'
import { StepActions } from '@/features/topic/step-actions'
import { useAiStatus } from '@/features/ai/ai-status'
import { NextToday } from '@/features/learning/next-today'
import { ExpectedMiss } from '@/features/learning/expected-miss'
import { statusLabel, useServerDraft } from '@/features/learning/use-server-draft'
import { apiFetch, isApiError } from '@/lib/api/client'
import { type QuizAnswer } from '@/lib/learning/quiz-answers'
import { parseReviewDraft, type ReviewDraft } from '@/lib/drafts/review-draft'
import { reviewSessionHref } from '@/lib/learning/review-links'
import type { PublicSessionItem, SessionSummary, SessionView } from '@/lib/learning/review-session-types'
import { useFocusWhen } from '@/lib/hooks/use-focus'
import { useQuestionMotion } from '@/lib/question-motion'
import { cn } from '@/lib/utils'

type Props = {
  courseId: string
  /** A review filtered to this topic. */
  topicId?: string
  /** A drill on this concept. */
  conceptId?: string
  /** The failing concept that drill is for, when it is on its prerequisite. */
  forConceptId?: string
  /** A session already started (the address holds it, so a reload goes on where the student was). */
  sessionId?: string
}

const POLL_MS = 2000

/**
 * Where the student was reading, kept in this tab so a reload comes back to the same screen. The server only knows the first
 * unanswered question, so without this a reload after a miss skips the feedback the student was reading.
 */
const readingKey = (sessionId: string) => `margins-review:${sessionId}`

function readReading(sessionId: string): { index: number } | null {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(readingKey(sessionId)) ?? 'null')
    const index = (parsed as { index?: unknown } | null)?.index
    return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? { index } : null
  } catch {
    return null
  }
}

function writeReading(sessionId: string, index: number | null, phase: 'feedback' | 'question') {
  try {
    if (index === null) window.sessionStorage.removeItem(readingKey(sessionId))
    else window.sessionStorage.setItem(readingKey(sessionId), JSON.stringify({ sessionId, index, phase }))
  } catch {
    // Storage can be blocked; a reload then goes to the next unanswered question, as before.
  }
}

// The easy questions a review opens with carry no label: "Warm-up" is the topic's own step (questions before reading), not this.
const PHASE_LABEL: Partial<Record<PublicSessionItem['phase'], string>> = {
  retest: 'Fresh retest',
  prerequisite: 'Before this',
}

type Loading = { state: 'starting' } | { state: 'empty'; legacyReview: boolean } | { state: 'error'; message: string; /** The session in the address is gone or is not theirs: trying again cannot help. */ gone: boolean } | { state: 'ready'; view: SessionView }

/**
 * A review session or concept drill, one question at a time. The student answers, optionally says how
 * sure they are, and checks; the feedback stays until they press Next. Nothing moves on by itself, so the
 * pause after a miss is theirs to think in (spec §7.4). When every question is answered a review serves a
 * fresh question for each miss before the summary.
 */
export function ReviewSession({ courseId, topicId, conceptId, forConceptId, sessionId }: Props) {
  const [loading, setLoading] = React.useState<Loading>({ state: 'starting' })
  const [cursor, setCursor] = React.useState<number | null>(null)
  // A right answer goes straight on to the next question (one tap, not two); the note says it was right and keeps the feedback a tap away.
  const [rightNote, setRightNote] = React.useState<number | null>(null)
  const startedRef = React.useRef(false)
  // The session this page made (or was given). Trying again after a failed read goes on with it: starting once more would make a second one.
  const sessionIdRef = React.useRef<string | undefined>(sessionId)
  const motion = useQuestionMotion(cursor ?? 0)

  const adopt = React.useCallback((view: SessionView) => {
    setLoading({ state: 'ready', view })
    setCursor((current) => {
      if (current !== null) return current
      // A reload: go back to the answer the student was reading when it is stored and still there, else to the next unanswered question.
      const reading = view.status === 'complete' ? null : readReading(view.id)
      if (reading && reading.index < view.items.length && view.answered[String(reading.index)]) return reading.index
      return view.next ?? view.items.length
    })
  }, [])

  const start = React.useCallback(async () => {
    setLoading({ state: 'starting' })
    setCursor(null)
    try {
      let id = sessionIdRef.current
      if (!id && !conceptId) {
        // Today's review in progress is gone on with, not started again (spec 18.7): the same kind of session (the same topic filter).
        const found = await apiFetch<{ session: { sessionId: string; short: boolean; topicId: string | null } | null }>(`/api/projects/${courseId}/review-sessions?active=1`).catch(() => null)
        if (found?.session && !found.session.short && found.session.topicId === (topicId ?? null)) {
          id = found.session.sessionId
          sessionIdRef.current = id
          const url = new URL(window.location.href)
          url.searchParams.set('session', id)
          window.history.replaceState(null, '', url)
        }
      }
      if (!id) {
        const created = await apiFetch<{ status: 'created' | 'empty'; sessionId?: string; legacyReview?: boolean }>(`/api/projects/${courseId}/review-sessions`, {
          method: 'POST',
          body: JSON.stringify(conceptId ? { conceptId, forConceptId } : topicId ? { topicId } : {}),
        })
        if (created.status === 'empty' || !created.sessionId) return setLoading({ state: 'empty', legacyReview: created.legacyReview === true })
        id = created.sessionId
        sessionIdRef.current = id
        // The address holds the session, so a reload finds it again instead of starting another.
        const url = new URL(window.location.href)
        url.searchParams.set('session', id)
        window.history.replaceState(null, '', url)
      }
      adopt(await apiFetch<SessionView>(`/api/review-sessions/${id}`))
    } catch (error) {
      const gone = isApiError(error) && !!sessionId && (error.status === 404 || error.status === 403)
      setLoading({ state: 'error', gone, message: isApiError(error) ? error.message : 'Could not start the review. Try again.' })
    }
  }, [adopt, conceptId, courseId, forConceptId, sessionId, topicId])

  React.useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void start()
  }, [start])

  // While questions are being written, ask again every couple of seconds (the server picks up the finished
  // job on each read). A failed read leaves the view as it was, so the next ask is scheduled by a tick that
  // always moves, not by the view; and a hidden tab waits until it is visible again.
  const view = loading.state === 'ready' ? loading.view : null
  const viewId = view?.id
  const preparing = view?.status === 'preparing'
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    if (!viewId || !preparing) return
    const onVisible = () => {
      if (!document.hidden) setTick((t) => t + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    let timer: number | undefined
    if (!document.hidden) {
      timer = window.setTimeout(async () => {
        try {
          adopt(await apiFetch<SessionView>(`/api/review-sessions/${viewId}`))
        } catch {
          // Try again on the next tick.
        } finally {
          setTick((t) => t + 1)
        }
      }, POLL_MS)
    }
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [adopt, preparing, viewId, tick])

  // Remember the screen the student is on, so a reload returns to it (a miss's feedback, or the question after a right answer).
  const readingId = view?.id
  const readingAnswered = view && cursor !== null ? !!view.answered[String(cursor)] : false
  const readingDone = !!view && view.status === 'complete' && cursor !== null && cursor >= view.items.length
  React.useEffect(() => {
    if (!readingId || cursor === null) return
    if (readingDone) writeReading(readingId, null, 'question')
    else writeReading(readingId, cursor, readingAnswered ? 'feedback' : 'question')
  }, [readingId, cursor, readingAnswered, readingDone])

  if (loading.state === 'starting') return <Status title="Getting your questions ready" busy />
  if (loading.state === 'empty') {
    // A topic with no concepts is reviewed with its quiz questions: say so rather than "nothing is due".
    if (loading.legacyReview && topicId) {
      return (
        <EmptyState
          icon={<ArrowsClockwise />}
          title="This topic is reviewed with its quiz"
          action={
            <Button asChild variant="primary">
              <Link href={`/courses/${courseId}/review#review-${topicId}`}>Review with quiz questions</Link>
            </Button>
          }
          secondary={<Link href={`/courses/${courseId}/review`}>Back to Review</Link>}
        >
          Its review is due, but this topic has no idea questions yet, so it is reviewed with the questions from its quizzes.
        </EmptyState>
      )
    }
    return (
      <NothingDue courseId={courseId} drill={!!conceptId}>
        {conceptId
          ? 'This idea has no questions to practice with yet. Open its topic and take a quiz first.'
          : 'No idea needs another look today. Your next reviews appear on the Review page as they come due.'}
      </NothingDue>
    )
  }
  if (loading.state === 'error') {
    return (
      <div className="flex flex-col gap-4">
        <InlineAlert tone="danger">{loading.message}</InlineAlert>
        <div className="flex gap-2">
          {loading.gone ? null : (
            <Button variant="primary" icon={<ArrowsClockwise />} onClick={() => void start()}>
              Try again
            </Button>
          )}
          <Button asChild variant={loading.gone ? 'primary' : 'secondary'}>
            <Link href={`/courses/${courseId}/review`}>Back to Review</Link>
          </Button>
        </div>
      </div>
    )
  }

  const session = loading.view
  if (session.status === 'failed') {
    return (
      <div className="flex flex-col gap-4">
        <InlineAlert tone="danger">{session.message ?? 'We could not prepare this review.'}</InlineAlert>
        <Button asChild variant="secondary" className="self-start">
          <Link href={`/courses/${courseId}/review`}>Back to Review</Link>
        </Button>
      </div>
    )
  }

  const position = cursor ?? session.items.length
  const item = session.items[position]
  if (!item) {
    if (session.status === 'complete' && session.summary) return <Summary courseId={courseId} session={session} summary={session.summary} conceptId={conceptId} forConceptId={forConceptId} />
    return (
      <Status
        title={session.items.some((_i, index) => session.answered[String(index)]) ? 'Writing a fresh question on what you missed' : 'Writing your questions'}
        detail="This takes a moment. The next question appears here as soon as it is ready."
        busy
      />
    )
  }

  const answered = session.answered[String(position)]
  const total = session.items.length
  const answeredCount = Object.keys(session.answered).length
  const isLast = position === total - 1
  return (
    <div className={cn(sheet.step.root, 'flex-1 pb-28 pt-5 sm:pb-16 lg:pt-10')}>
      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-7 max-sm:pb-5')}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 pb-2.5 text-small text-fg-3">
            <h1 className="tabular">
              Question {position + 1} of {total}
              {session.retestsComing ? ', retests at the end' : null}
            </h1>
            <p>
              {PHASE_LABEL[item.phase] ? <span className="font-medium text-fg-2">{PHASE_LABEL[item.phase]}: </span> : null}
              <span data-session-context="">{[item.topicName, ...item.conceptNames].filter(Boolean).join(' · ')}</span>
            </p>
          </div>
          <Progress aria-label="Questions answered" value={(answeredCount / total) * 100} />
        </div>
      </div>
      <p role="status" className="sr-only">
        {rightNote !== null && session.answered[String(rightNote)]?.correct ? 'Correct.' : ''}
      </p>
      <Step
        key={`${position}:${item.question.question_text}`}
        courseId={courseId}
        sessionId={session.id}
        position={position}
        motion={motion}
        item={item}
        result={answered}
        isLast={isLast}
        aside={
          <>
            <RightNote courseId={courseId} session={session} position={rightNote} />
            {/* Why the student is here, said until the first answer: a quick practice names its size, a drill says what it is for. */}
            {answeredCount === 0 ? (
              <div data-testid="session-entry-note">
                {/* The size of the commitment first; a drill also says what it is for. */}
                <Note
                  heading="p"
                  title={`${session.short ? `${SHORT_SESSION_NAME} · ` : session.kind === 'drill' ? 'One idea that needs another look · ' : ''}About ${itemMinutes(total, 'up')} minutes · ${plural(total, 'question')}`}
                >
                  {session.closingRetests ? 'Anything you miss comes back once at the end.' : null}
                </Note>
              </div>
            ) : null}
          </>
        }
        canSkip={!isLast}
        complete={session.status === 'complete'}
        firstMiss={Object.values(session.answered).filter((entry) => !entry.correct).length === 1}
        closingRetests={session.closingRetests}
        onPrevious={
          position > 0 && session.answered[String(position - 1)]
            ? () => {
                setRightNote(null)
                setCursor(position - 1)
              }
            : undefined
        }
        onGraded={(view) => {
          // A new result replaces the note about the last right answer.
          setRightNote(null)
          adopt(view)
        }}
        onNext={() => {
          setRightNote(null)
          setCursor(position + 1)
        }}
        onRight={() => {
          setRightNote(position)
          setCursor(position + 1)
        }}
      />
    </div>
  )
}

/**
 * Nothing is due (or a drill with no questions). Quick practice is offered below as a plain alternative, so the student does not have
 * to work out whether optional practice exists; a drill has none to offer, it points at the topic's quiz instead.
 */
function NothingDue({ courseId, drill, children }: { courseId: string; drill: boolean; children: React.ReactNode }) {
  const { start, starting, error } = useStartShortSession(courseId)
  return (
    <EmptyState
      icon={<CheckCircle />}
      title={drill ? 'Nothing to drill on this yet' : 'Nothing is due'}
      action={
        drill ? (
          <Button asChild variant="primary">
            <Link href={`/courses/${courseId}/review`}>Back to Review</Link>
          </Button>
        ) : (
          <Button variant="primary" onClick={() => void start()} loading={starting}>
            Try {SHORT_SESSION_NAME.toLowerCase()} instead
          </Button>
        )
      }
      secondary={
        drill ? undefined : (
          <Button asChild variant="link">
            <Link href={`/courses/${courseId}/review`}>Back to Review</Link>
          </Button>
        )
      }
    >
      {children}
      {error ? <InlineAlert className="mt-3 text-left" tone="danger">{error}</InlineAlert> : null}
    </EmptyState>
  )
}

function Status({ title, detail, busy }: { title: string; detail?: string; busy?: boolean }) {
  return (
    <div role="status" className="flex flex-col items-center px-4 py-16 text-center">
      {busy ? <Spinner className="size-5 text-fg-2" /> : null}
      <p className="mt-4 text-subheading text-fg">{title}</p>
      {detail ? <p className="mt-1.5 max-w-[52ch] text-small text-fg-2">{detail}</p> : null}
    </div>
  )
}

/** "Where to look" for a missed item: the first claim of each concept it tests, as links that open the reader there. */
function Pointers({ pointers }: { pointers: NonNullable<SessionView['answered'][string]['pointers']> }) {
  if (pointers.length === 0) return null
  return (
    <p className="text-small leading-[22px] text-fg-2" data-testid="where-to-look">
      Where to look:{' '}
      {pointers.map((pointer, position) => (
        <React.Fragment key={pointer.conceptId}>
          {position > 0 ? ', ' : null}
          <Link href={pointer.href} className="text-fg underline underline-offset-2">
            {pointerText(pointer, pointers.length > 1)}
          </Link>
        </React.Fragment>
      ))}
    </p>
  )
}

/**
 * After a right answer the session goes straight on (spec 7.4, A9). This says so in the margin of the next question and keeps the
 * feedback of that answer one tap away. (The session reads the word out from a live region of its own, which stays on the page.)
 */
function RightNote({ courseId, session, position }: { courseId: string; session: SessionView; position: number | null }) {
  const [open, setOpen] = React.useState<number | null>(null)
  const shown = position !== null && session.answered[String(position)]?.correct ? position : null
  const item = shown === null ? null : session.items[shown]
  const result = shown === null ? undefined : session.answered[String(shown)]
  const entries: ReviewEntry[] =
    item && result && shown !== null ? [{ index: shown, question: item.question, review: { ...result.review, questionIndex: shown }, answer: result.answer }] : []
  if (shown === null || !item) return null
  return (
    <div data-testid="right-note">
      <Note mark="right" title="Correct." heading="p">
        <button
          type="button"
          aria-expanded={open === shown}
          onClick={() => setOpen(open === shown ? null : shown)}
          className="min-h-6 rounded-chip underline decoration-border-strong underline-offset-[3px] hover:text-fg pointer-coarse:min-h-11"
        >
          {open === shown ? 'Hide the feedback' : 'See the feedback'}
        </button>
      </Note>
      {open === shown ? (
        <div className="mt-3 border-t border-border pt-4">
          <ResultList entries={entries} courseId={courseId} topicId={item.topicId} />
        </div>
      ) : null}
    </div>
  )
}

type StepProps = {
  courseId: string
  sessionId: string
  position: number
  motion: string
  item: PublicSessionItem
  result: SessionView['answered'][string] | undefined
  isLast: boolean
  /** The margin beside an open question: how the last answer went, or what this session is. */
  aside: React.ReactNode
  /** Another question is left after this one, so it can be skipped for now. */
  canSkip: boolean
  complete: boolean
  /** This is the first miss of the session: say that misses come back (when the session retests them). */
  firstMiss: boolean
  closingRetests: boolean
  /** Opens the answer before this one, read-only (its result is already held). Absent on the first question. */
  onPrevious?: () => void
  onGraded: (view: SessionView) => void
  onNext: () => void
  /** The answer was right: go straight on to the next question. */
  onRight: () => void
}

/** One question: the answer form, then (after a miss) the feedback with Next. A right answer goes straight on. Remounts for each question. */
function Step({ courseId, sessionId, position, motion, item, result, isLast, aside, canSkip, complete, firstMiss, closingRetests, onPrevious, onGraded, onNext, onRight }: StepProps) {
  const draftHook = useServerDraft<ReviewDraft>('review', `${sessionId}:${position}`, { projectId: courseId, parse: parseReviewDraft })
  // The text is kept here as it is typed; the draft hook saves it (a closed tab, a reload or another device loses nothing).
  const [typed, setTyped] = React.useState<ReviewDraft | null>(null)
  const draft: ReviewDraft = typed ?? draftHook.value ?? { answer: '' }
  const setDraft = (update: (current: ReviewDraft) => ReviewDraft) => {
    const next = update(draft)
    setTyped(next)
    if (next.answer || next.thinking || next.confidence !== undefined) draftHook.set(next)
    else void draftHook.clear()
  }
  // Phone only: confidence and working sit behind one line under Check answer, open from the start when the student already added some.
  const [extrasOpen, setExtrasOpen] = React.useState(() => draft.confidence !== undefined || !!draft.thinking)
  const [gradingDown, setGradingDown] = React.useState(false)
  const { report } = useAiStatus()
  const [submitting, setSubmitting] = React.useState<'check' | 'idk' | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const headingRef = React.useRef<HTMLHeadingElement>(null)

  // Focus lands on the feedback when it arrives, and on the question when a new one opens.
  React.useEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [result])

  async function send(kind: 'check' | 'idk') {
    if (submitting) return
    if (kind === 'check' && !draft.answer.trim()) return
    setSubmitting(kind)
    setError(null)
    try {
      const answer =
        kind === 'idk'
          ? { answer: '', idk: true }
          : {
              answer: draft.answer,
              ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
              ...(draft.confidence !== undefined && draft.confidenceLevel ? { confidenceLevel: draft.confidenceLevel } : {}),
              ...(draft.thinking ? { thinking: draft.thinking } : {}),
            }
      const view = await apiFetch<SessionView>(`/api/review-sessions/${sessionId}/answer`, { method: 'POST', body: JSON.stringify({ index: position, answer }) })
      await draftHook.clear()
      onGraded(view)
      // Right answers go straight on; a miss waits for the student (the pause after a miss is theirs).
      if (view.answered[String(position)]?.correct) onRight()
    } catch (caught) {
      // The shared AI status learns of it too, so the banner and every other AI action agree.
      if (isApiError(caught)) report(caught.code)
      setGradingDown(isApiError(caught) && caught.status === 503)
      setError(isApiError(caught) ? caught.message : 'Could not check that answer. Try again.')
    } finally {
      setSubmitting(null)
    }
  }

  async function skip() {
    setSubmitting('check')
    setError(null)
    try {
      const view = await apiFetch<SessionView>(`/api/review-sessions/${sessionId}/skip`, { method: 'POST', body: JSON.stringify({ index: position }) })
      await draftHook.clear()
      onGraded(view)
    } catch (caught) {
      setError(isApiError(caught) ? caught.message : 'Could not skip that question. Try again.')
    } finally {
      setSubmitting(null)
    }
  }

  if (result) {
    const resultEntries: ReviewEntry[] = [{ index: position, question: item.question, review: { ...result.review, questionIndex: position, dontKnow: result.idk === true || result.review.dontKnow === true }, answer: result.answer }]
    return (
      <div data-question="">
        <h2 ref={headingRef} tabIndex={-1} className="sr-only outline-none">
          {result.correct ? 'Correct' : result.idk ? "You said you don't know" : 'Not quite'}. Feedback for question {position + 1}.
        </h2>
        <ResultList
          entries={resultEntries}
          courseId={courseId}
          topicId={item.topicId}
          layout="sheet"
          whole
          after={() =>
            result.correct ? null : (
              <>
                {/* The notes already end with "From file, p. N" when the question has a source: a pointer to the same place is left out. */}
                <Pointers pointers={pointersNotShown(result.pointers ?? [], result.review.sources)} />
                {firstMiss && closingRetests ? (
                  <p className="text-small leading-[22px] text-fg-2" data-testid="length-notice">
                    Misses come back once at the end in a new form.
                  </p>
                ) : null}
              </>
            )
          }
        >
          <StepActions>
            <Button size="lg" variant="primary" onClick={onNext}>
              <span className="inline-flex items-center gap-1.5">
                {isLast && !complete ? 'Continue' : isLast ? 'See session summary' : 'Next question'}
                <ArrowRight className="size-4" />
              </span>
            </Button>
            {onPrevious ? (
              <Button size="lg" variant="ghost" onClick={onPrevious}>
                Previous answer
              </Button>
            ) : null}
          </StepActions>
        </ResultList>
      </div>
    )
  }

  const saved = statusLabel(draftHook.status)
  return (
    <div className={cn(sheet.step.row, 'max-lg:flex max-lg:flex-col')} data-question="">
      <div className={sheet.step.print}>
        <h2 ref={headingRef} tabIndex={-1} className="sr-only outline-none">
          Question {position + 1}
        </h2>
        {/* Only the question moves in: a transform on the whole step would hold the phone's fixed bar inside it. */}
        <div className={motion}>
          <IdeaHistory past={item.past} idea={item.conceptNames[0]} />
          <QuestionRenderer question={item.question} value={draft.answer} onChange={(answer) => setDraft((d) => ({ ...d, answer }))} showPoints={false} shortcuts />
        </div>
        {/* On a phone confidence and working wait behind one "optional" line; wider screens keep them inline. */}
        <button
          type="button"
          aria-expanded={extrasOpen}
          onClick={() => setExtrasOpen((open) => !open)}
          className="mt-4 hidden min-h-11 items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg max-sm:inline-flex"
        >
          Add confidence or working (optional)
          <CaretDown className={cn('size-3.5 transition-transform duration-180', extrasOpen && 'rotate-180')} aria-hidden />
        </button>
        <div className={cn(!extrasOpen && 'max-sm:hidden')}>
          <ConfidenceRow
            value={draft.confidence}
            level={draft.confidenceLevel as QuizAnswer['confidenceLevel']}
            optionCount={optionCountOf(item.question)}
            defaultOpen
            onChange={(confidenceLevel, confidence) => setDraft((d) => ({ ...d, confidence, confidenceLevel }))}
          />
          <ThinkingBox value={draft.thinking ?? ''} onChange={(thinking) => setDraft((d) => ({ ...d, thinking }))} />
        </div>
        {error ? (
          <InlineAlert className="mt-6" tone="danger">
            {error}
          </InlineAlert>
        ) : null}
        <StepActions className="mt-7">
          <CheckAnswerButton size="lg" variant="primary" onClick={() => void send('check')} loading={submitting === 'check'} disabled={!draft.answer.trim() || !!submitting} picked={isPickedQuestion(item.question.question_type)} disabledReason={submitting ? '' : undefined}>
            Check answer
          </CheckAnswerButton>
          <Button size="lg" variant="ghost" onClick={() => void send('idk')} loading={submitting === 'idk'} disabled={!!submitting}>
            I don&apos;t know
          </Button>
          {gradingDown && canSkip ? (
            <Button size="lg" variant="secondary" onClick={() => void skip()} disabled={!!submitting}>
              Skip for now
            </Button>
          ) : null}
          {onPrevious ? (
            <Button size="lg" variant="ghost" className="max-sm:hidden" onClick={onPrevious} disabled={!!submitting}>
              Previous answer
            </Button>
          ) : null}
          {saved && draft.answer ? <p className="ml-auto text-small text-fg-3 max-sm:hidden">{saved}</p> : null}
        </StepActions>
        {onPrevious ? (
          <Button variant="ghost" className="-ml-3.5 mt-4 min-h-11 sm:hidden" onClick={onPrevious} disabled={!!submitting}>
            Previous answer
          </Button>
        ) : null}
      </div>
      <div className={cn(sheet.step.margin, 'flex flex-col gap-[22px] max-lg:order-first max-lg:mb-6 max-lg:mt-0 max-lg:empty:hidden')}>{aside}</div>
    </div>
  )
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** The topic of the first question that was missed, or null when nothing was missed: where the student goes to look at it again. */
function missedTopic(session: SessionView): { id: string; name: string } | null {
  for (const item of session.items) {
    const answer = session.answered[String(item.index)]
    if (answer && !answer.correct) return { id: item.topicId, name: item.topicName }
  }
  return null
}

/**
 * The end of a review or drill (spec 7.4). Misses are listed with where to read about them and the help for them is a row of
 * links; the one main button is the next thing on today's plan. A drill that went 0 of N still shows what to read.
 */
function Summary({ courseId, session, summary, conceptId, forConceptId }: { courseId: string; session: SessionView; summary: SessionSummary; conceptId?: string; forConceptId?: string }) {
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  useFocusWhen(true, headingRef)
  const list = (names: string[]) => names.join(', ')
  /** The names with a link to the page about each one, where there is one. */
  const read = (names: string[]) =>
    names.map((name, index) => {
      const pointer = help?.pointers.find((item) => item.conceptName === name)
      return (
        <React.Fragment key={name}>
          {index > 0 ? ', ' : null}
          {pointer ? (
            <Link href={pointer.href} className="text-fg underline underline-offset-2">
              {name}
            </Link>
          ) : (
            name
          )}
        </React.Fragment>
      )
    })
  const help = summary.helpAfterMiss
  const missed = summary.total - summary.correct
  // What is still shaky, each idea with the page to read about it. An idea with no pointer keeps its name, and when none has one
  // the topic it came from is the way in.
  const trouble = missed > 0
  const pointers = help?.pointers ?? []
  const shaky = [...new Set([...summary.stillShaky, ...pointers.map((pointer) => pointer.conceptName).filter((name) => !summary.recovered.includes(name) && !summary.notRetested.includes(name) && !summary.leftOut.includes(name))])].map((name) => ({
    name,
    pointer: pointers.find((pointer) => pointer.conceptName === name) ?? null,
  }))
  const topic = trouble && pointers.length === 0 ? missedTopic(session) : null
  const notes = summary.recovered.length + summary.notRetested.length + summary.leftOut.length > 0 || !trouble
  return (
    <section aria-labelledby="summary-heading" className={cn(sheet.step.root, 'flex-1 pb-16 pt-6 lg:pt-10')}>
      <div className={sheet.step.row}>
        <div className={sheet.step.print}>
          <h1 ref={headingRef} id="summary-heading" className="text-title text-fg outline-none">
            {session.kind === 'drill' ? 'Drill done' : 'Review done'}
          </h1>
          <p className="mt-1.5 text-body text-fg-2">
            You got {summary.correct} of {plural(summary.total, 'question')} right
            {summary.retests.total > 0
              ? `, then ${summary.retests.correct} of ${plural(summary.retests.total, 'fresh retest')} right.`
              : '.'}
          </p>
          <div aria-live="polite" className="mt-1 empty:hidden">
            <ExpectedMiss surface="review_summary" summaryMissedShare={summary.total > 0 ? missed / summary.total : 0} />
          </div>
          {shaky.length > 0 ? (
            <section aria-labelledby="shaky-heading" className="mt-7" data-testid="what-to-read">
              <h2 id="shaky-heading" className="text-heading text-fg">
                Still shaky
              </h2>
              <p className="mt-0.5 text-small text-fg-2">
                {summary.stillShaky.length === 0 ? 'Read these again before you try more questions.' : shaky.length === 1 ? 'It comes back in your next review.' : 'They come back in your next review.'}
              </p>
              <ul className="mt-2 divide-y divide-border border-y border-border">
                {shaky.map(({ name, pointer }) => (
                  <li key={name} className="flex min-h-11 items-center justify-between gap-4 py-2 text-body text-fg">
                    {pointer ? (
                      <Link href={pointer.href} className="min-w-0 rounded-chip underline decoration-border-strong underline-offset-[3px] hover:decoration-current">
                        {name}
                      </Link>
                    ) : (
                      name
                    )}
                    {pointer?.page ? <span className="tabular shrink-0 text-small text-fg-2">p. {pointer.page}</span> : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {trouble && (topic || help?.explainer || help?.easierStep || (session.kind === 'drill' && conceptId)) ? (
            <div className="mt-5 flex flex-wrap items-center gap-2">
              {topic ? (
                <Button asChild variant="secondary">
                  <Link href={`/courses/${courseId}/topics/${topic.id}`}>Go to {topic.name}</Link>
                </Button>
              ) : null}
              {help?.explainer ? (
                <Button asChild variant="secondary">
                  <Link href={help.explainer.href}>Read the explanation</Link>
                </Button>
              ) : null}
              {help?.easierStep ? (
                <Button asChild variant="secondary">
                  <Link href={help.easierStep.href}>{help.easierStep.label}</Link>
                </Button>
              ) : null}
              {session.kind === 'drill' && conceptId ? (
                <Button asChild variant="secondary">
                  {/* A full page load: the session in the address is this one, and a client move to the same page would keep it. */}
                  <a href={reviewSessionHref(courseId, { conceptId, forConceptId })}>Drill this again</a>
                </Button>
              ) : null}
            </div>
          ) : null}
          <NextToday courseId={courseId} className="mt-10" />
        </div>
        {notes ? (
          <div className={cn(sheet.step.margin, 'flex flex-col gap-[22px]')}>
            {summary.recovered.length > 0 ? (
              <Note heading="h2" mark="right" title="Back on track">
                {list(summary.recovered)}
              </Note>
            ) : null}
            {summary.notRetested.length > 0 ? (
              <Note heading="h2" title="Not retested">
                {read(summary.notRetested)}. No new question could be written just now, so it comes back in your next review.
              </Note>
            ) : null}
            {summary.leftOut.length > 0 ? (
              <Note heading="h2" title="Left for next time">
                <span data-testid="left-out">
                  {read(summary.leftOut)}.{' '}
                  {summary.retestLimit
                    ? `This session retests ${summary.retestLimit === 1 ? 'one miss' : `only ${summary.retestLimit} misses`}, so ${summary.leftOut.length === 1 ? 'this one comes' : 'these come'} back in your next review.`
                    : `This session doesn't retest misses, so ${summary.leftOut.length === 1 ? 'this one comes' : 'these come'} back in your next review.`}
                </span>
              </Note>
            ) : null}
            {summary.recovered.length === 0 && summary.stillShaky.length === 0 && summary.notRetested.length === 0 && summary.leftOut.length === 0 && !trouble ? (
              <Note heading="h2" mark="right" title="Nothing missed">
                Every question was right, so nothing needed a retest.
              </Note>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  )
}
