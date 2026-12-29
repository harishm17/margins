'use client'

import * as React from 'react'
import { CaretDown, Plus } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { InlineAlert } from '@/components/ui/inline-alert'
import { sheet, topicSheet } from '@/components/ui/margin-sheet'
import { Note } from '@/components/learning/note'
import { formatDate, formatDateTime, formatScore, pluralize } from '@/lib/format'
import { RETRY_WAIT_TEXT } from '@/lib/learning/missed'
import { localDateParts } from '@/lib/learning/study-plan-time'
import { browserTimeZone } from '@/lib/utils/timezone'
import type { QuizAttemptData, QuizSetData, TopicReview } from '@/server/queries/topic'
import { cn } from '@/lib/utils'
import { GenerateOptions } from './generation-ui'
import { ReviewActions } from './review-actions'
import { ReviewList, buildEntries } from './quiz-review-list'
import { ViewSkeleton } from './skeletons'
import { useGeneration } from './topic-provider'
import { useHydrated } from './use-hydrated'

const TYPE_LABELS: Record<string, string> = {
  multiple_choice: 'multiple choice',
  short_answer: 'short answer',
  numerical: 'numerical',
  true_false: 'true or false',
}

/** "multiple choice, short answer, numerical", in the order the types first appear. */
export function questionMix(set: QuizSetData): string {
  const seen = new Set<string>()
  for (const question of set.questions) seen.add(question.question_type)
  return [...seen].map((type) => TYPE_LABELS[type] ?? type).join(', ')
}

/** The prediction select's "no prediction" value (an option value cannot be empty). */
const SKIP = 'skip'

function Attempt({
  attempt,
  set,
  showSet,
  courseId,
  topicId,
}: {
  attempt: QuizAttemptData
  set: QuizSetData | undefined
  showSet: boolean
  courseId: string
  topicId: string
}) {
  const [open, setOpen] = React.useState(false)
  const panelId = React.useId()
  const entries = React.useMemo(
    () => (set && attempt.review ? buildEntries(set.questions, attempt.review, attempt.answers) : []),
    [set, attempt.review, attempt.answers]
  )

  return (
    <li className="py-3">
      <div className="flex items-center gap-3">
        <time dateTime={attempt.takenAt} suppressHydrationWarning className="tabular min-w-0 flex-1 text-small text-fg">
          {formatDateTime(attempt.takenAt)}
          {showSet ? <span className="ml-2 text-fg-3">{set?.label ?? 'Earlier set'}</span> : null}
        </time>
        <span className="text-body-strong tabular text-fg">{formatScore(attempt.score)}</span>
        <Button
          size="sm"
          variant="ghost"
          className="-mr-2.5"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="inline-flex items-center gap-1">
            Review
            <CaretDown className={cn('size-3.5 transition-transform duration-180', open && 'rotate-180')} />
          </span>
        </Button>
      </div>
      {open ? (
        <div id={panelId} className="mb-4 mt-4">
          {entries.length > 0 ? (
            <ReviewList entries={entries} courseId={courseId} topicId={topicId} attemptId={attempt.id} />
          ) : (
            <p className="py-4 text-small text-fg-2">The review isn&apos;t available for this attempt any more.</p>
          )}
        </div>
      ) : null}
    </li>
  )
}

type QuizLobbyProps = {
  courseId: string
  topicId: string
  review: TopicReview
  sets: QuizSetData[]
  attempts: QuizAttemptData[]
  setId: string
  onSetChange: (id: string) => void
  /** `predicted` is how many questions the student expects to get right, when they said. */
  onStart: (predicted?: number) => void
  /** A new set is being written: the lobby body gives way to a skeleton. */
  generating: boolean
  /** A harder quiz was asked for (the transfer-quiz activity); `fresh` says the open set is a new all-hard one. */
  harder?: { fresh: boolean }
  /** A saved quiz on this set: "Resume (6 of 10 answered)". */
  resume?: { answered: number } | null
  onResume?: () => void
  /** The server refused to start this set again: it was taken today (RETRY_TOMORROW). */
  refused?: boolean
  /** "New questions": a fresh set at the topic's band. */
  onNewQuestions?: () => void
  /** The quiz was just left with "Save and finish later". */
  savedNote?: boolean
}

const dayOf = (instant: Date, timeZone: string) => {
  const { year, month, day } = localDateParts(instant, timeZone)
  return `${year}-${month}-${day}`
}

/** Pick a set, see how you did, start, or create a new set. */
export function QuizLobby({ courseId, topicId, review, sets, attempts, setId, onSetChange, onStart, generating, harder, resume, onResume, refused, onNewQuestions, savedNote }: QuizLobbyProps) {
  const hydrated = useHydrated()
  const { generate, starting } = useGeneration('quiz')
  const set = sets.find((item) => item.id === setId) ?? sets[0]
  const setAttempts = attempts.filter((attempt) => attempt.setId === set.id)
  const best = setAttempts.length > 0 ? Math.max(...setAttempts.map((attempt) => attempt.score)) : null
  const multipleSets = sets.length > 1
  // The same questions open from the next local day (spec 7.3): today a set that was taken offers new questions instead.
  const hydratedToday = hydrated ? dayOf(new Date(), browserTimeZone()) : null
  const takenToday = refused === true || (hydratedToday !== null && setAttempts.some((attempt) => dayOf(new Date(attempt.takenAt), browserTimeZone()) === hydratedToday))
  const [predicted, setPredicted] = React.useState(SKIP)
  const predictedId = React.useId()
  const predictedPanelId = React.useId()
  const [guessOpen, setGuessOpen] = React.useState(false)
  const retryNoteId = React.useId()
  const showNewSet = !(takenToday && onNewQuestions)
  // A prediction was for the set it was made on.
  const predictedHere = predicted === SKIP || Number(predicted) <= set.questions.length ? predicted : SKIP

  // One main button on the screen. A harder set that was asked for and is not written yet is it; a quiz of this set waits beside it.
  const wantsHarder = !!harder && !harder.fresh && !generating
  const guess = predictedHere === SKIP ? undefined : Number(predictedHere)

  return (
    <div data-sheet="" className={topicSheet}>
      {/* The notes beside it may be taller than the way in: they span both rows, so the past attempts stay close under it. */}
      <div className={cn(sheet.step.row, 'lg:grid-rows-[auto_1fr]')}>
        <div className={sheet.step.print}>
          {generating ? (
            <>
              <h2 className="sr-only">Quiz</h2>
              <ViewSkeleton kind="quiz" />
            </>
          ) : (
            <>
              <h2 className="text-title text-fg">Quiz</h2>
              <p className="mt-1 text-body text-fg-2">
                {multipleSets ? null : `${set.label}. `}
                {pluralize(set.questions.length, 'question')}: {questionMix(set)}
              </p>
              {multipleSets ? (
                <Select
                  aria-label="Quiz set"
                  value={set.id}
                  onValueChange={onSetChange}
                  className="mt-4 w-64 max-w-full"
                  options={sets.map((item) => ({
                    value: item.id,
                    label: hydrated ? `${item.label}, ${formatDate(item.createdAt)}` : item.label,
                    hint: pluralize(item.questions.length, 'question'),
                  }))}
                />
              ) : null}

              {savedNote ? (
                <InlineAlert className="mt-5" tone="accent">
                  Your answers are saved. Pick up where you left off from this quiz&apos;s page.
                </InlineAlert>
              ) : null}

              {resume && onResume ? (
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <Button size="lg" variant="primary" onClick={onResume}>
                    Resume ({resume.answered} of {set.questions.length} answered)
                  </Button>
                  {!takenToday ? (
                    <Button size="lg" variant="ghost" onClick={() => onStart(guess)}>
                      Start over
                    </Button>
                  ) : null}
                </div>
              ) : takenToday ? (
                <div className="mt-6" data-testid="retry-tomorrow">
                  <p id={retryNoteId} className="text-small text-fg-2">
                    {RETRY_WAIT_TEXT}
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    {onNewQuestions ? (
                      <Button size="lg" variant={wantsHarder ? 'secondary' : 'primary'} onClick={onNewQuestions}>
                        New questions
                      </Button>
                    ) : null}
                    {/* The attempted set has a visible state of its own: it is not lost, it opens tomorrow. */}
                    <Button size="lg" variant="ghost" disabled disabledReason="The same questions open tomorrow.">
                      Retake tomorrow
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-6 flex flex-col items-start gap-3">
                  <Button size="lg" variant={wantsHarder ? 'secondary' : 'primary'} onClick={() => onStart(guess)}>
                    Start quiz
                  </Button>
                  {/* The guess is a small extra after the way in, only where a quiz can be started: not on a set that opens tomorrow. */}
                  <button
                    type="button"
                    aria-expanded={guessOpen}
                    aria-controls={predictedPanelId}
                    onClick={() => setGuessOpen((current) => !current)}
                    className="inline-flex min-h-8 items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11"
                  >
                    Guess your score (optional)
                    <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', guessOpen && 'rotate-180')} />
                  </button>
                  <div id={predictedPanelId} hidden={!guessOpen}>
                    <label htmlFor={predictedId} className="text-small text-fg-2">
                      How many you expect to get right
                    </label>
                    <Select
                      id={predictedId}
                      value={predictedHere}
                      onValueChange={setPredicted}
                      className="mt-1.5 w-56"
                      placeholder="No prediction"
                      options={[
                        { value: SKIP, label: 'No prediction' },
                        ...Array.from({ length: set.questions.length + 1 }, (_unused, count) => ({
                          value: String(count),
                          label: `${count} of ${set.questions.length}`,
                        })),
                      ]}
                    />
                    <p className="mt-1.5 text-small text-fg-3">You see it next to your result at the end.</p>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className={cn(sheet.step.margin, 'flex flex-col gap-6 lg:row-span-2')}>
          {harder && !generating ? (
            <Note title="A harder quiz">
              {harder.fresh ? (
                'Every question in this set is hard, and you have not taken it yet. It checks that what you know holds up on new questions.'
              ) : (
                <>
                  You know this topic well. A set of hard questions you have not seen checks that it holds up on new questions.
                  <Button
                    className="mt-3 flex"
                    variant="primary"
                    loading={starting}
                    onClick={() => void generate('regenerate', { question_count: 10, difficulty_level: 'hard' })}
                  >
                    Create a harder set
                  </Button>
                </>
              )}
            </Note>
          ) : null}
          {review.due && !generating ? (
            <Note title="Due for review">
              {review.missedCount > 0
                ? `You missed ${review.missedCount === 1 ? 'a question' : `${review.missedCount} questions`} lately. ${
                    review.retryOpensAt ? 'Take new questions on the same ideas' : `Answer ${review.missedCount === 1 ? 'it' : 'them'} again, or take new questions on the same ideas`
                  }.`
                : 'Take a fresh set of questions to keep this topic strong.'}
              <div className="mt-3">
                <ReviewActions courseId={courseId} topicId={topicId} missedCount={review.missedCount} retryOpensAt={review.retryOpensAt} emphasis={false} />
              </div>
            </Note>
          ) : null}
          <Note title="How it is graded">You see the results when you submit. Short answers get written feedback.</Note>
          {/* One way to a new set at a time: once this set has been taken today, "New questions" is it. */}
          {showNewSet ? (
            <GenerateOptions kind="quiz" mode="regenerate" submitLabel="Create quiz set" align="start">
              <Button variant="secondary" icon={<Plus />} className="self-start" disabled={generating}>
                New quiz set
              </Button>
            </GenerateOptions>
          ) : null}
        </div>

        {attempts.length > 0 ? (
          <section aria-labelledby="past-attempts" className={cn(sheet.step.print, 'pt-12')}>
            <div className="flex items-baseline justify-between gap-4 border-b border-border pb-2">
              <h3 id="past-attempts" className="text-heading text-fg">
                Past attempts
              </h3>
              {best !== null ? <p className="tabular text-small text-fg-2">Best on this set {formatScore(best)}</p> : null}
            </div>
            <ul className="divide-y divide-border">
              {attempts.slice(0, 10).map((attempt) => (
                <Attempt
                  key={attempt.id}
                  attempt={attempt}
                  set={sets.find((item) => item.id === attempt.setId)}
                  showSet={multipleSets}
                  courseId={courseId}
                  topicId={topicId}
                />
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  )
}
