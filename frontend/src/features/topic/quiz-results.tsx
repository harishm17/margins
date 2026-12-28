'use client'

import { pointerText, pointersNotShown } from '@/lib/topics/sources'
import { focusElement } from '@/lib/hooks/use-focus'
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CaretDown, Check } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { sheet, topicSheet } from '@/components/ui/margin-sheet'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { toast } from '@/components/ui/toaster'
import { NextToday } from '@/features/learning/next-today'
import { ExpectedMiss } from '@/features/learning/expected-miss'
import type { HelpAfterMiss } from '@/lib/learning/instruction-server'
import { apiFetch } from '@/lib/api/client'
import { CONFIDENCE_LEVELS, CONFIDENCE_WORDS, QUIZ_RATING, type ConfidenceId } from '@/lib/learning/calibration'
import { formatScore, pluralize } from '@/lib/format'
import { cn } from '@/lib/utils'
import { reviewSessionHref } from '@/lib/learning/review-links'
import type { PublicQuizQuestion } from '@/lib/learning/quiz-questions'
import { groupResults, SURE_CONFIDENCE, type QuizReviewItem } from '@/lib/learning/quiz-review'
import { studyOutcome, nextReviewLabel } from '@/lib/learning/consequence'
import { browserTimeZone } from '@/lib/utils/timezone'
import { buildEntries, ReviewList, type ReviewEntry } from './quiz-review-list'
import { partialLine, type PartialQuiz } from '@/lib/learning/quiz-partial'

export type QuizResult = {
  score: number
  earnedPoints: number
  totalPoints: number
  bestScore: number
  review: QuizReviewItem[]
  answers: Record<string, string>
  /** How sure the student was, by question index, for the questions where they said (spec §5.7). */
  confidence?: Record<string, number>
  /** How many they expected to get right, when they said in the lobby. */
  predicted?: number
  /** What the attempt changed: when the topic is next reviewed, and how its mastery moved. */
  outcome?: { nextReviewAt: string | null; mastery: number | null; previousMastery: number | null }
  /** Where to look for the missed questions (spec 18.5), and which concepts each missed question tests. */
  helpAfterMiss?: HelpAfterMiss
  missedConcepts?: Record<string, string[]>
  /** The saved attempt, once the server has one ("Explain this mistake" refers to it). */
  attemptId?: string
}

/** Copy drafts for Harish to review (spec 18.6, 18.10). */
export const SOLID_FOR_NOW_TEXT = 'Solid for now. It counts as solid once it holds up on another day.'

/**
 * "Where to look: p. 12" for one missed question: the page of the first claim of each concept it tests, as links that
 * open the reader there. A concept with no page is named instead. Null when the question has no pointer.
 */
export function pointerLine(pointers: HelpAfterMiss['pointers']): { conceptId: string; text: string; href: string }[] {
  const several = pointers.length > 1
  return pointers.map((pointer) => ({
    conceptId: pointer.conceptId,
    href: pointer.href,
    text: pointerText(pointer, several),
  }))
}

const points = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

/** What the student expected beside what they got, in words that work without a colour. */
function predictionLine(predicted: number, actual: number) {
  const expected = `You expected to get ${pluralize(predicted, 'question')} right and got ${actual}.`
  if (actual === predicted) return `${expected} Your estimate was spot on.`
  return `${expected} ${actual > predicted ? 'You knew more than you thought.' : 'It was harder than it felt.'}`
}

function ConfidencePrompt({ topicId, onSaved }: { topicId: string; onSaved: (nextReviewAt: string | null) => void }) {
  const router = useRouter()
  const [chosen, setChosen] = React.useState<ConfidenceId | ''>('')
  const [saving, setSaving] = React.useState(false)
  const [next, setNext] = React.useState<string | null>(null)

  async function choose(level: ConfidenceId) {
    if (saving || chosen !== '') return
    setSaving(true)
    try {
      const saved = await apiFetch<{ nextReviewAt: string | null }>(`/api/topics/${topicId}/confidence`, {
        method: 'POST',
        json: { source: 'quiz', value: QUIZ_RATING[level] },
      })
      setChosen(level)
      // The rating moves the review date: the line above and the topic header say the new one.
      onSaved(saved?.nextReviewAt ?? null)
      React.startTransition(() => router.refresh())
      const next = nextReviewLabel(saved?.nextReviewAt, new Date(), browserTimeZone())
      setNext(next)
      toast.success(next ? `Saved. ${next}.` : 'Saved. Your review date is updated.')
    } catch {
      toast.error("Couldn't save that. Try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <p id="confidence-label" className="text-body-strong text-fg">
        How sure were you overall?
      </p>
      <SegmentedControl
        aria-labelledby="confidence-label"
        className="mt-2"
        value={chosen}
        disabled={saving || chosen !== ''}
        onValueChange={(level) => level && choose(level)}
        options={CONFIDENCE_LEVELS.map((level) => ({
          value: level.id,
          label: (
            <span className="inline-flex items-center gap-1">
              {chosen === level.id ? <Check weight="bold" className="size-3.5" aria-hidden /> : null}
              {CONFIDENCE_WORDS[level.id]}
            </span>
          ),
        }))}
      />
      <p className="mt-2 text-small text-fg-2" aria-live="polite">
        {next ? `${next}.` : 'Guessing or Unsure brings the next review back tomorrow.'}
      </p>
    </div>
  )
}

/** The score, a filter, every question reviewed, and a confidence rating. */
export function QuizResults({
  courseId,
  topicId,
  questions,
  result,
  voiceHref,
  onNewQuestions,
  onHarderSet,
  onClose,
}: {
  courseId: string
  topicId: string
  questions: PublicQuizQuestion[]
  result: QuizResult
  voiceHref: string
  onNewQuestions: () => void
  /** "Harder set": a new set of hard questions (offered when every answer was right and sure). */
  onHarderSet?: () => void
  onClose: () => void
}) {
  const [filter, setFilter] = React.useState<'all' | 'missed'>('all')
  const [othersOpen, setOthersOpen] = React.useState(false)
  const othersId = React.useId()
  // With misses the review opens on the first missed question, with a way to the next; "All questions" shows the whole list.
  const [oneAtATime, setOneAtATime] = React.useState(true)
  const [missedAt, setMissedAt] = React.useState(0)
  // The question-by-question review is a section the student opens on a phone, so the score, what to do next and the way
  // out are on the first screen; a wide screen has the room and shows it. (Results are drawn after an answer is graded, in the
  // browser, so the screen's width is known here.)
  const [reviewOpen, setReviewOpen] = React.useState(() => typeof window === 'undefined' || !window.matchMedia('(max-width: 639px)').matches)
  const reviewId = React.useId()
  // Focus moves to the results when they arrive, so a screen reader starts at the score and not at the page's top.
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => {
    focusElement(headingRef.current)
  }, [])
  const entries = React.useMemo(
    () => buildEntries(questions, result.review, result.answers),
    [questions, result.review, result.answers]
  )
  const missed = entries.filter((entry) => !entry.review.isCorrect)
  // The question you were sure about and got wrong comes first: it is the one worth reading most closely.
  const missedList = [...missed].sort((a, b) => Number((result.confidence?.[String(b.index)] ?? 0) >= SURE_CONFIDENCE) - Number((result.confidence?.[String(a.index)] ?? 0) >= SURE_CONFIDENCE) || a.index - b.index)
  // The order of spec §5.7: sure and wrong, other wrong, right but unsure, solid.
  const sections = React.useMemo(() => {
    const confidence = Object.fromEntries(Object.entries(result.confidence ?? {}).map(([key, value]) => [key, { confidence: value }]))
    const groups = groupResults(entries.map((entry) => entry.review), confidence)
    const byIndex = new Map(entries.map((entry) => [entry.index, entry]))
    const pick = (items: QuizReviewItem[]) => items.flatMap((item) => byIndex.get(item.questionIndex) ?? [])
    return [
      { key: 'sure-wrong', title: 'You were sure about these', note: 'You felt sure and it was wrong. A miss like this is the one you remember best, so read the answer closely.', entries: pick(groups.sureWrong), missed: true },
      { key: 'wrong', title: groups.sureWrong.length > 0 ? 'Other wrong answers' : 'Wrong answers', note: null, entries: pick(groups.wrong), missed: true },
      { key: 'unsure-right', title: "Right, but you weren't sure", note: 'Worth one more look so the answer holds next time.', entries: pick(groups.unsureRight), missed: false },
      { key: 'solid', title: 'Solid answers', note: null, entries: pick(groups.solid), missed: false },
    ].filter((section) => section.entries.length > 0 && (filter === 'all' || section.missed))
  }, [entries, result.confidence, filter])
  const correctCount = entries.filter((entry) => entry.review.isCorrect).length
  // Every answer right and sure: "Solid for now" and a harder set. The label does not change; solid still needs another day (spec 18.6).
  const allRightAndSure =
    entries.length > 0 && entries.every((entry) => entry.review.isCorrect && (result.confidence?.[String(entry.index)] ?? 0) >= SURE_CONFIDENCE)
  const help = result.helpAfterMiss
  const pointersFor = (index: number, shown: Parameters<typeof pointersNotShown>[1]) => {
    const ids = result.missedConcepts?.[String(index)]
    return ids && help ? pointerLine(pointersNotShown(help.pointers.filter((pointer) => ids.includes(pointer.conceptId)), shown)) : []
  }
  /** What follows the notes of a missed question: where to look, and a fresh question on the same idea. */
  const afterMissed = (entry: ReviewEntry) => {
    const lines = pointersFor(entry.index, entry.review.sources)
    const concept = result.missedConcepts?.[String(entry.index)]?.[0]
    if (lines.length === 0 && !concept) return null
    return (
      <div className="flex flex-col items-start gap-2 text-small text-fg-2">
        {lines.length > 0 ? (
          <p data-testid="where-to-look">
            Where to look:{' '}
            {lines.map((line, position) => (
              <React.Fragment key={line.conceptId}>
                {position > 0 ? ', ' : null}
                <Link href={line.href} className="text-fg underline underline-offset-2" scroll={false}>
                  {line.text}
                </Link>
              </React.Fragment>
            ))}
          </p>
        ) : null}
        {concept ? (
          <Button asChild variant="link" className="px-0 pointer-coarse:min-h-11">
            <Link href={reviewSessionHref(courseId, { conceptId: concept })} data-testid="fresh-question">
              Try a fresh question on this
            </Link>
          </Button>
        ) : null}
      </div>
    )
  }
  const review = (shown: ReviewEntry[], missedOnes: boolean, one = false) => (
    <ReviewList
      entries={shown}
      courseId={courseId}
      topicId={topicId}
      attemptId={result.attemptId}
      layout="sheet"
      whole={one}
      after={missedOnes ? afterMissed : undefined}
    >
      {one ? (
        <div className="flex flex-wrap items-center gap-2 pb-10">
          {missed.length > 1 ? (
            <Button variant="secondary" onClick={() => setMissedAt((current) => (current + 1) % missed.length)} data-testid="next-missed">
              Next missed question
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => setOneAtATime(false)} data-testid="all-questions">
            All {entries.length} questions
          </Button>
        </div>
      ) : null}
    </ReviewList>
  )
  // The help for a miss: its first idea, in the student's own pages (or its explanation). New questions, a harder set and voice
  // practice are the quieter choices beside it. The one main button on the screen is the next thing on today's plan, below them.
  // A link that opens at the passage comes first, then an explanation already written, then one that only names a page.
  const repairLink = help?.pointers.find((pointer) => pointer.chunkId) ?? (help?.explainer?.ready ? help.explainer : null) ?? help?.pointers[0] ?? help?.explainer
  const repair = missed.length > 0 && !(allRightAndSure && onHarderSet) && repairLink ? { href: repairLink.href, label: 'Review the first missed idea' } : null
  // New questions lead only when nothing else does: no repair link, no harder set.
  const newQuestionsFirst = !repair && !(allRightAndSure && onHarderSet)
  const score = formatScore(result.score)
  // What this quiz changed, in the student's own days (the browser's zone).
  // The review date is the topic's, and a confidence rating below moves it: both lines read the same value.
  const [nextReviewAt, setNextReviewAt] = React.useState<string | null | undefined>(undefined)
  const outcome = result.outcome
    ? { ...result.outcome, nextReviewAt: nextReviewAt === undefined ? result.outcome.nextReviewAt : nextReviewAt }
    : null
  const outcomeText = outcome ? studyOutcome(outcome, new Date(), browserTimeZone()) : null

  return (
    <div data-sheet="" className={topicSheet}>
      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-10')}>
          <h2 ref={headingRef} tabIndex={-1} className="tabular text-title text-fg outline-none">
            {points(result.earnedPoints)} of {points(result.totalPoints)} points
          </h2>
          <div className="mt-2 flex flex-col gap-1 text-body text-fg-2">
            <p data-testid="quiz-counts">
              <span className="tabular">{correctCount}</span> of <span className="tabular">{entries.length}</span> {entries.length === 1 ? 'question' : 'questions'} right,{' '}
              <span className="tabular">{score}</span>.
            </p>
            {result.predicted !== undefined ? <p>{predictionLine(result.predicted, correctCount)}</p> : null}
            {outcomeText ? <p>{outcomeText}</p> : null}
            {allRightAndSure ? <p data-testid="solid-for-now">{SOLID_FOR_NOW_TEXT}</p> : null}
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-2">
            {allRightAndSure && onHarderSet ? (
              <Button variant="secondary" onClick={onHarderSet}>
                Harder set
              </Button>
            ) : repair ? (
              <Button asChild variant="secondary">
                <Link href={repair.href} scroll={false} data-testid="review-first-missed">
                  {repair.label}
                </Link>
              </Button>
            ) : (
              <Button variant="secondary" onClick={onNewQuestions}>
                New questions
              </Button>
            )}
            <Button
              variant="ghost"
              aria-expanded={othersOpen}
              aria-controls={othersId}
              onClick={() => setOthersOpen((current) => !current)}
              data-testid="other-ways"
            >
              <span className="inline-flex items-center gap-1.5">
                Other ways to study
                <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', othersOpen && 'rotate-180')} />
              </span>
            </Button>
          </div>
          <div id={othersId} hidden={!othersOpen} className="mt-3 flex flex-wrap items-center gap-2" data-testid="quiz-help">
            {newQuestionsFirst ? null : (
              <Button variant="secondary" onClick={onNewQuestions}>
                New questions
              </Button>
            )}
            <Button asChild variant="secondary">
              <Link href={voiceHref} scroll={false}>
                Voice practice
              </Link>
            </Button>
            {help?.explainer ? (
              <Button asChild variant="secondary">
                <Link href={help.explainer.href} scroll={false}>
                  Read the explanation of what you missed
                </Link>
              </Button>
            ) : null}
            {help?.easierStep ? (
              <Button asChild variant="secondary">
                <Link href={help.easierStep.href} scroll={false}>
                  {help.easierStep.label}
                </Link>
              </Button>
            ) : null}
          </div>

          <NextToday courseId={courseId} className="mt-8" />
        </div>

        <div className={cn(sheet.step.margin, 'flex flex-col gap-[22px] max-lg:mb-8 max-lg:mt-0')}>
          <ConfidencePrompt topicId={topicId} onSaved={setNextReviewAt} />
          <div aria-live="polite" className="text-small leading-[22px] text-fg-2 empty:hidden">
            <ExpectedMiss surface="quiz_results" summaryMissedShare={1 - result.score / 100} />
          </div>
          {result.bestScore > result.score ? (
            <p className="text-small text-fg-2" data-testid="quiz-best">
              Your best is <span className="tabular">{formatScore(result.bestScore)}</span>.
            </p>
          ) : null}
        </div>
      </div>

      <div className="sm:hidden">
        <Button variant="ghost" className="-ml-3.5" aria-expanded={reviewOpen} aria-controls={reviewId} onClick={() => setReviewOpen((current) => !current)}>
          <span className="inline-flex items-center gap-1.5">
            {reviewOpen ? 'Hide the question review' : `Review the questions${missed.length > 0 ? ` (${missed.length} missed)` : ''}`}
            <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', reviewOpen && 'rotate-180')} />
          </span>
        </Button>
      </div>

      <div id={reviewId} className={cn(!reviewOpen && 'max-sm:hidden')}>
        {oneAtATime && missed.length > 0 ? (
          <section aria-label="Missed questions" className="max-sm:mt-2" data-testid="missed-one">
            <div className={sheet.step.row}>
              <h3 className={cn(sheet.step.print, 'tabular pb-3 text-small text-fg-3')} data-testid="missed-position">
                Missed question {Math.min(missedAt, missed.length - 1) + 1} of {missed.length}
              </h3>
            </div>
            {review([missedList[Math.min(missedAt, missed.length - 1)]], true, true)}
          </section>
        ) : (
          <>
            <SegmentedControl
              className="max-sm:mt-2"
              aria-label="Filter questions"
              value={filter}
              onValueChange={setFilter}
              options={[
                { value: 'all', label: `All ${entries.length}` },
                { value: 'missed', label: `Missed ${missed.length}` },
              ]}
            />
            {sections.length > 0 ? (
              sections.map((section) => (
                <section key={section.key} aria-labelledby={`results-${section.key}`} className="mt-8">
                  <div className={sheet.step.row}>
                    <div className={cn(sheet.step.print, 'pb-5')}>
                      <h3 id={`results-${section.key}`} className="text-heading text-fg">
                        {section.title} <span className="tabular font-normal text-fg-3">({section.entries.length})</span>
                      </h3>
                      {section.note ? <p className="mt-0.5 text-small text-fg-2">{section.note}</p> : null}
                    </div>
                  </div>
                  {review(section.entries, section.missed)}
                </section>
              ))
            ) : (
              <p className="py-8 text-small text-fg-2">You got every question right. Nothing to review here.</p>
            )}
          </>
        )}
      </div>

      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-16')}>
          <div className="border-t border-border pt-4">
            <Button variant="ghost" className="-ml-3.5" onClick={onClose}>
              Back to quiz
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The multiple choice, true or false and numerical answers of a quiz whose short answers wait for the AI (spec 18.9):
 * what is graded, question by question, and a line that says what waits. There is no overall score until everything is graded.
 */
export function PartialResults({
  courseId,
  topicId,
  questions,
  partial,
  waiting,
}: {
  courseId: string
  topicId: string
  questions: PublicQuizQuestion[]
  partial: PartialQuiz
  /** The wait for the short answers, said before the answers that are in. */
  waiting: React.ReactNode
}) {
  const entries = React.useMemo(() => buildEntries(questions, partial.review, partial.answers), [questions, partial.review, partial.answers])
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => {
    focusElement(headingRef.current)
  }, [])
  return (
    <section aria-labelledby="partial-results" data-sheet="" className={topicSheet} data-testid="partial-results">
      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-8')}>
          <h2 id="partial-results" ref={headingRef} tabIndex={-1} className="text-title text-fg outline-none">
            Graded so far
          </h2>
          <p className="mt-1.5 text-body text-fg-2">{partialLine(partial.summary)}</p>
          <div className="mt-6">{waiting}</div>
        </div>
      </div>
      <ReviewList entries={entries} courseId={courseId} topicId={topicId} layout="sheet" />
    </section>
  )
}
