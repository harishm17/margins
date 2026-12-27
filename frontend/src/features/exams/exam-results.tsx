'use client'

import { usePolling } from '@/lib/hooks/use-polling'
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CaretDown, CaretRight, WarningCircle } from '@phosphor-icons/react/dist/ssr'
import { ReviewItem, reviewStatus } from '@/components/learning/review-item'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { MathText } from '@/components/ui/math-text'
import { Progress } from '@/components/ui/progress'
import { ProgressRing, scoreRingSize } from '@/components/ui/progress-ring'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Spinner } from '@/components/ui/spinner'
import { useJob } from '@/features/jobs/use-job'
import { explainMistakeHref } from '@/lib/ask/explain'
import { GRADING_WAITING_TITLE, gradingWaitingText } from '@/lib/ai/messages'
import { NextToday } from '@/features/learning/next-today'
import { useWaitedFor } from '@/features/ai/ai-status'
import { calibrationLine, examCalibration, isSureAndWrong } from '@/lib/exams/results'
import { describeJobFailure } from '@/lib/jobs/failure-message'
import { isWaitingForAi } from '@/lib/jobs/poll-job'
import { cn } from '@/lib/utils'
import { touchInlineHit } from '@/components/ui/styles'
import type { ExamResult } from '@/server/queries/mock-exams'
import { DisagreeButton, GradeAgainButton, PracticeMissedButton, StartExamButton } from './exam-actions'
import { formatScore } from './exam-options'

type Graded = Extract<ExamResult, { status: 'graded' }>
type NotGraded = Extract<ExamResult, { status: 'grading' | 'failed' }>

type Filter = 'all' | 'missed' | 'blank' | 'review'

const pointsText = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

/** The page says this while grading waits for the AI (copy for review). */
/**
 * Grading in progress: a calm panel that refreshes the page when the job finishes. While the AI is
 * unavailable the grading job waits instead of failing, and the panel says the answers are saved.
 */
export function GradingPanel({ result }: { result: NotGraded }) {
  const router = useRouter()
  const { job, timedOut } = useJob(result.jobId, {
    timeoutMs: 300_000,
    onSettled: () => router.refresh(),
  })
  const waiting = job ? isWaitingForAi(job) : result.waitingForAi
  const until = useWaitedFor()

  // With no job to follow (it was just created), or while it waits for the AI (which can take
  // longer than the poller waits), look again now and then.
  const slow = waiting || timedOut
  usePolling(() => router.refresh(), { active: !result.jobId || slow, intervalMs: slow ? 20_000 : 4000, maxPolls: slow ? 45 : 75 })

  if (waiting) {
    return (
      <div role="status" aria-live="polite" className="mx-auto flex max-w-[480px] flex-col items-center py-16 text-center">
        <h2 className="text-heading text-fg">{GRADING_WAITING_TITLE}</h2>
        <p className="mt-1.5 text-small text-fg-2">{gradingWaitingText(until)}</p>
      </div>
    )
  }

  return (
    <div role="status" aria-live="polite" className="mx-auto flex max-w-[480px] flex-col items-center py-16 text-center">
      <h2 className="text-heading text-fg">Grading your exam</h2>
      <p className="mt-1.5 text-small text-fg-2">
        {timedOut
          ? 'Still working in the background. You can leave this page and come back.'
          : 'Short answers are read one by one, so this can take a minute. You can leave this page.'}
      </p>
      <Progress
        aria-label="Grading progress"
        className="mt-6 max-w-[320px]"
        indeterminate
        value={job?.progressPercent ?? 0}
      />
    </div>
  )
}

/** Grading did not finish. The answers are safe; "Grade again" tries once more. */
export function GradingFailed({ result }: { result: NotGraded }) {
  return (
    <div className="max-w-[560px] py-4">
      <InlineAlert
        tone="danger"
        icon={<WarningCircle />}
        title="Grading didn't finish"
        action={<GradeAgainButton courseId={result.courseId} examId={result.examId} submissionId={result.id} size="md" navigate={false} />}
      >
        Your answers are saved. {describeJobFailure(result.errorCode, 'grade_exam')}
      </InlineAlert>
      <div className="mt-5">
        <Button asChild variant="link">
          <Link href={`/courses/${result.courseId}/exams`}>Back to mock exams</Link>
        </Button>
      </div>
    </div>
  )
}

/** A topic's row under "Where to focus". With one topic only, its score is the whole exam's, shown by the ring above. */
function FocusRow({ topic, courseId, showScore, instead }: { topic: Graded['topics'][number]; courseId: string; showScore: boolean; instead: string | null }) {
  const low = topic.percent < 60
  const href = topic.linkable && topic.topicId ? `/courses/${courseId}/topics/${topic.topicId}` : null
  return (
    <li className="relative flex items-center gap-4 border-b border-border py-3">
      <span className="min-w-0 flex-1 break-words text-body text-fg">
        {/* The whole row opens the topic. The one recommended first step, for the weakest topic, is the button under the score. */}
        {href ? (
          <Link href={href} className="after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-chip pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">
            {topic.topicName}
          </Link>
        ) : (
          topic.topicName
        )}
      </span>
      {showScore && instead ? (
        // A topic left blank was not tested, and an answer that needs review has no points yet: 0% would say the student knows nothing about it.
        <span className="shrink-0 text-small text-fg-3">{instead}</span>
      ) : showScore ? (
        <>
          {/* The track has an edge, and 0% is an empty track: a dot at 0% looked like a bar that had not drawn. */}
          <span aria-hidden="true" className="hidden h-1.5 w-32 shrink-0 overflow-hidden rounded-full ring-1 ring-inset ring-control sm:block">
            <span
              className={cn('block h-full rounded-full', low ? 'bg-learning' : 'bg-accent')}
              style={{ width: `${Math.max(0, Math.min(100, topic.percent))}%` }}
            />
          </span>
          <span className="w-12 shrink-0 text-right tabular text-body-strong text-fg">{formatScore(topic.percent)}</span>
        </>
      ) : null}
      <span className="flex w-6 shrink-0 justify-end">{href ? <CaretRight aria-hidden="true" className="size-4 text-fg-3" /> : null}</span>
    </li>
  )
}

/**
 * Several topics in one row under what they share: those the exam got nothing answered on (a "Not answered" row each would
 * bury the few that were tested), and those with full marks, which are no place to focus. Each name still opens its topic.
 */
function TopicNamesRow({ label, topics, courseId }: { label: string; topics: Graded['topics']; courseId: string }) {
  return (
    <li className="relative border-b border-border py-3">
      <p className="text-small text-fg-3">{label}</p>
      <p className="mt-1 text-body text-fg">
        {topics.map((topic, index) => (
          <React.Fragment key={topic.topicId ?? topic.topicName}>
            {index > 0 ? ', ' : null}
            {topic.linkable && topic.topicId ? (
              <Link
                href={`/courses/${courseId}/topics/${topic.topicId}`}
                data-inline-hit=""
                className={cn('underline decoration-border-strong underline-offset-[3px] hover:decoration-fg-3', touchInlineHit)}
              >
                {topic.topicName}
              </Link>
            ) : (
              topic.topicName
            )}
          </React.Fragment>
        ))}
      </p>
    </li>
  )
}

type RowStatus = ReturnType<typeof reviewStatus> | 'blank'

const STATUS_WORD: Record<RowStatus, { label: string; tone: 'accent' | 'warning' | 'neutral' }> = {
  blank: { label: 'Not answered', tone: 'neutral' },
  correct: { label: 'Correct', tone: 'accent' },
  partial: { label: 'Partly correct', tone: 'warning' },
  incorrect: { label: 'Missed', tone: 'warning' },
  review: { label: 'Needs review', tone: 'neutral' },
}

/**
 * One question as a labelled row (number, outcome, the start of the question, points) that opens to the full review: a phone
 * shows twenty of them on a short page instead of twenty long reviews. Only an open row mounts the review, so the regrade
 * control and the answer key appear where the student is reading.
 */
function QuestionRow({
  number,
  questionText,
  status,
  points,
  pointsEarned,
  open,
  onToggle,
  children,
}: {
  number: number
  questionText: string
  status: RowStatus
  points: number
  pointsEarned: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const panelId = React.useId()
  const word = STATUS_WORD[status]
  // The question's start with its maths and emphasis rendered, as the open review renders them. Stripping the dollar signs
  // left the LaTeX inside them showing ("250\,n\log n"; WF4 recording, 2026-12-03).
  const preview = questionText.replace(/\s+/g, ' ').trim()
  return (
    <li className="border-b border-border last:border-b-0">
      <div>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className="flex min-h-11 w-full items-center gap-3 py-2.5 text-left focus-visible:rounded-control"
        >
          <span className="tabular w-6 shrink-0 text-body-strong text-fg-3">{number}</span>
          <Badge tone={word.tone} className="shrink-0">
            {word.label}
          </Badge>
          {/* Open, the review below prints the question whole, so the row does not print its start as well. */}
          <span className="min-w-0 flex-1 text-small text-fg-2">
            <span className={cn('break-words', open && 'sr-only')}>
              <MathText>{preview}</MathText>
            </span>
          </span>
          <span className={cn('shrink-0 tabular text-small text-fg-2', !open && 'max-sm:sr-only')}>
            {pointsText(pointsEarned)} of {pointsText(points)} {points === 1 ? 'pt' : 'pts'}
          </span>
          <CaretDown aria-hidden="true" className={cn('size-4 shrink-0 text-fg-3 transition-transform duration-180', open && 'rotate-180')} />
        </button>
      </div>
      {open ? (
        <ul id={panelId} className="pb-1 pl-9">
          {children}
        </ul>
      ) : null}
    </li>
  )
}

/** A second grading is running: the page keeps the earlier results and refreshes when the new ones land. */
function RegradeBanner({ jobId, waitingForAi }: { jobId: string; waitingForAi: boolean }) {
  const router = useRouter()
  const { job } = useJob(jobId, { timeoutMs: 300_000, onSettled: () => router.refresh() })
  const waiting = job ? isWaitingForAi(job) : waitingForAi
  const until = useWaitedFor()
  usePolling(() => router.refresh(), { active: waiting, intervalMs: 20_000, maxPolls: 45 })
  return (
    <div role="status" className="flex items-center gap-2.5 rounded-control bg-surface-2 px-3.5 py-3 text-small text-fg">
      <Spinner className="text-accent" />
      <span>
        {waiting
          ? `Grading again will finish when ${until}. These results stay until then.`
          : 'Grading again. These results stay until the new ones are ready, and this page updates by itself.'}
      </span>
    </div>
  )
}

/** The student wrote or picked something: a blank is not a wrong answer. */
const isAnswered = (question: { studentAnswer: string | null }) => !!question.studentAnswer?.trim()

/** The graded results: score, where to focus, and every question with its review. */
export function GradedResults({ result, submittedLabel }: { result: Graded; submittedLabel: string }) {
  const [filter, setFilter] = React.useState<Filter>('all')
  const lostPoints = result.questions.filter((q) => isAnswered(q) && !q.isCorrect && !q.needsReview)
  const blank = result.questions.filter((q) => !isAnswered(q))
  const review = result.questions.filter((q) => q.needsReview)
  const shown = filter === 'all' ? result.questions : filter === 'missed' ? lostPoints : filter === 'blank' ? blank : review
  // The answers the student was sure about and got wrong come first (spec §5.9).
  const sureWrong = shown.filter(isSureAndWrong)
  const others = shown.filter((question) => !isSureAndWrong(question))
  const calibration = examCalibration(result.questions)
  // Topics with at least one answered question: a topic left blank was not tested, so it is not the weakest.
  const answeredTopics = new Set(result.questions.filter(isAnswered).map((q) => q.topicId))
  const isTopicAnswered = (topic: Graded['topics'][number]) => !!topic.topicId && answeredTopics.has(topic.topicId)
  // Two or more topics left blank share one row under "Where to focus".
  const tested = result.topics.filter(isTopicAnswered)
  const untested = result.topics.filter((topic) => !isTopicAnswered(topic))
  const foldUntested = untested.length > 1
  const fullMarks = tested.filter((topic) => topic.percent >= 100)
  // An answer that needs review holds no points until it is graded, so its topic's score says nothing yet: it is never "the weakest".
  const isUngraded = (topic: Graded['topics'][number]) => review.some((q) => (topic.topicId ? q.topicId === topic.topicId : q.topicName === topic.topicName))
  const isScored = (topic: Graded['topics'][number]) => isTopicAnswered(topic) && !isUngraded(topic)
  const listed = (foldUntested ? tested : result.topics).filter((topic) => !fullMarks.includes(topic))
  const focus = [...listed.filter((topic) => !isUngraded(topic)), ...listed.filter(isUngraded)]
  // The weakest fully graded topic that has a page to open and something left to learn (topics come weakest first), else one left
  // blank, else one that waits for its grade.
  const openable = result.topics.filter((topic) => topic.linkable && topic.topicId && topic.percent < 100)
  const reviewTopic = openable.find(isScored) ?? openable.find((topic) => !isTopicAnswered(topic)) ?? openable[0] ?? null
  // Several graded topics level at the lowest score: none of them is "the" weakest.
  const reviewTied = !!reviewTopic && result.topics.filter((topic) => isScored(topic) && topic.percent === reviewTopic.percent).length > 1
  const reviewReason = !reviewTopic
    ? null
    : !isTopicAnswered(reviewTopic)
      ? 'Not answered in this exam.'
      : reviewTied || !isScored(reviewTopic)
        ? 'A good place to start.'
        : review.length > 0
          ? 'Your weakest topic among those fully graded.'
          : 'Your weakest topic in this exam.'
  // The first miss to read: one the student was sure about if there is one, otherwise the first missed. The rest start collapsed.
  const firstMiss = result.questions.find(isSureAndWrong) ?? lostPoints[0] ?? null
  const [open, setOpen] = React.useState<Set<number>>(() => new Set(firstMiss ? [firstMiss.questionIndex] : []))
  const allOpen = shown.length > 0 && shown.every((q) => open.has(q.questionIndex))
  const toggleQuestion = (index: number) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  const setAll = (expand: boolean) => setOpen(new Set(expand ? shown.map((q) => q.questionIndex) : []))

  const renderQuestion = (question: Graded['questions'][number]) => (
    <QuestionRow
      key={question.questionIndex}
      number={question.questionIndex + 1}
      questionText={question.questionText}
      status={isAnswered(question) ? reviewStatus(question) : 'blank'}
      points={question.points}
      pointsEarned={question.pointsEarned}
      open={open.has(question.questionIndex)}
      onToggle={() => toggleQuestion(question.questionIndex)}
    >
      {renderItem(question)}
    </QuestionRow>
  )

  const renderItem = (question: Graded['questions'][number]) => (
    <ReviewItem
      key={question.questionIndex}
      titled
      number={question.questionIndex + 1}
      questionText={question.questionText}
      status={reviewStatus(question)}
      points={question.points}
      pointsEarned={question.pointsEarned}
      studentAnswer={question.studentAnswer}
      studentAnswerIsOption={question.questionType === 'multiple_choice'}
      correctAnswer={question.correctAnswer}
      feedback={question.feedback}
      topicName={question.topicName}
      sources={question.sources}
      correctLabel={question.questionType === 'short_answer' ? 'Model answer' : 'Correct answer'}
      rubric={question.rubric}
      explainHref={explainMistakeHref(result.courseId, question.topicId, {
        questionText: question.questionText,
        studentAnswer: question.studentAnswer,
        sources: question.sources,
        item: { kind: 'exam', attemptId: result.id, index: question.questionIndex },
      })}
      gradeAction={
        question.questionType === 'short_answer' && question.studentAnswer ? (
          <DisagreeButton examId={result.examId} submissionId={result.id} disabled={!!result.regradeJobId} />
        ) : null
      }
    />
  )

  const options: { value: Filter; label: string }[] = [
    { value: 'all', label: `All ${result.questions.length}` },
    { value: 'missed', label: `Lost points ${lostPoints.length}` },
    ...(blank.length > 0 ? [{ value: 'blank' as const, label: `Not answered ${blank.length}` }] : []),
    ...(review.length > 0 ? [{ value: 'review' as const, label: `Needs review ${review.length}` }] : []),
  ]

  return (
    <div className="flex flex-col gap-12">
      {result.regradeJobId ? <RegradeBanner jobId={result.regradeJobId} waitingForAi={result.regradeWaitingForAi} /> : null}
      <section aria-label="Your score" className="flex flex-wrap items-center gap-x-6 gap-y-4">
        <ProgressRing
          size={scoreRingSize(result.score)}
          value={result.totalPoints > 0 ? result.score / 100 : null}
          aria-label={`Score ${formatScore(result.score)}`}
          label={formatScore(result.score)}
        />
        <div className="min-w-0">
          <p className={cn('tabular text-fg', result.score > 0 ? 'text-display' : 'text-title')}>
            {pointsText(result.earnedPoints)} <span className="text-fg-2">of {pointsText(result.totalPoints)} points</span>
          </p>
          <p className="mt-1 text-small text-fg-2">
            Submitted {submittedLabel}
          </p>
          {calibration ? <p className="mt-1 text-small text-fg-2">{calibrationLine(calibration)}</p> : null}
        </div>
      </section>

      {/* One filled button: the weakest topic of this exam. Practising the misses, today's plan and a retake are quiet beside it. */}
      <section aria-labelledby="exam-next" className="flex flex-col gap-4">
        {reviewTopic || result.practice ? (
          <>
            <h2 id="exam-next" className="text-heading text-fg">
              From this exam
            </h2>
            <div className="flex flex-col items-start gap-3">
              {reviewTopic ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Button asChild variant="primary" size="lg" className="max-w-full">
                    <Link href={`/courses/${result.courseId}/topics/${reviewTopic.topicId}`}>{`Review ${reviewTopic.topicName}`}</Link>
                  </Button>
                  <span className="text-small text-fg-2">{reviewReason}</span>
                </div>
              ) : null}
              {result.practice ? (
                <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-1', reviewTopic && '-ml-3.5')}>
                  <PracticeMissedButton
                    courseId={result.courseId}
                    submissionId={result.id}
                    count={result.practice.count}
                    variant={reviewTopic ? 'ghost' : 'primary'}
                  />
                  {reviewTopic ? <span className="text-small text-fg-2 max-sm:pl-3.5">After that, to check that it stuck.</span> : null}
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <h2 id="exam-next" className="sr-only">
            From this exam
          </h2>
        )}
        <div>
          <h3 className="text-caption text-fg-3">Other ways to study</h3>
          <div className="-ml-2.5 mt-1 flex flex-wrap gap-2">
            <StartExamButton courseId={result.courseId} examId={result.examId} variant="ghost" size="md" label="Retake exam" />
            <Button asChild variant="ghost">
              <Link href={`/courses/${result.courseId}/exams`}>Back to exams</Link>
            </Button>
          </div>
        </div>
        <NextToday courseId={result.courseId} quiet={!!reviewTopic || !!result.practice} className="mt-4" />
      </section>

      {result.topics.length > 0 ? (
        <section aria-labelledby="where-to-focus">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="where-to-focus" className="text-heading text-fg">
              {focus.length > 0 || foldUntested ? 'Where to focus' : 'Topics in this exam'}
            </h2>
            {focus.filter(isScored).length > 1 ? <span className="text-small text-fg-3">Weakest first</span> : null}
          </div>
          <ul className="mt-3 border-t border-border">
            {focus.map((topic) => (
              <FocusRow key={topic.topicId ?? topic.topicName} topic={topic} courseId={result.courseId} showScore={result.topics.length > 1} instead={!isTopicAnswered(topic) ? 'Not answered' : isUngraded(topic) ? 'Needs review' : null} />
            ))}
            {foldUntested ? <TopicNamesRow label="Not answered in this exam" topics={untested} courseId={result.courseId} /> : null}
            {fullMarks.length > 0 ? <TopicNamesRow label="Full marks in this exam" topics={fullMarks} courseId={result.courseId} /> : null}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="exam-questions-review">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="exam-questions-review" className="text-heading text-fg">
            Questions
          </h2>
          <SegmentedControl aria-label="Show questions" value={filter} onValueChange={setFilter} options={options} />
        </div>
        {shown.length > 1 ? (
          <div className="mt-2 -ml-2.5">
            <Button type="button" size="sm" variant="ghost" onClick={() => setAll(!allOpen)}>
              {allOpen ? 'Collapse all' : 'Expand all'}
            </Button>
          </div>
        ) : null}
        {shown.length === 0 ? (
          <p className="mt-6 text-small text-fg-2">
            {filter === 'missed' ? 'No answered question lost points.' : filter === 'blank' ? 'You answered every question.' : 'Nothing needs review.'}
          </p>
        ) : (
          <>
            {sureWrong.length > 0 ? (
              <div className="mt-5">
                <h3 className="text-body-strong text-fg">
                  You were sure about these <span className="tabular text-fg-3">({sureWrong.length})</span>
                </h3>
                <p className="mt-0.5 text-small text-fg-2">
                  You felt sure and it was wrong. A miss like this is the one you remember best, so read the answer closely.
                </p>
                <ol className="mt-2">{sureWrong.map(renderQuestion)}</ol>
              </div>
            ) : null}
            {others.length > 0 ? (
              <div className="mt-5">
                {sureWrong.length > 0 ? <h3 className="text-body-strong text-fg">Everything else</h3> : null}
                <ol className={sureWrong.length > 0 ? 'mt-2' : undefined}>{others.map(renderQuestion)}</ol>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  )
}
