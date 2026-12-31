'use client'

import * as React from 'react'
import Link from 'next/link'
import { CaretDown, ChatCircleText, CheckCircle, CircleHalf, MinusCircle, Question } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { sheet } from '@/components/ui/margin-sheet'
import { MathText } from '@/components/ui/math-text'
import { QuestionText, stemHasBlocks, stemIsLong } from '@/components/ui/question-text'
import { outcomeLabel } from '@/lib/learning/outcome-words'
import type { RubricLine, RubricResult } from '@/lib/learning/rubric'
import type { SourceRef } from '@/lib/topics/sources'
import { cn } from '@/lib/utils'
import { SourceLine } from './source-link'

/** Model text shown after a colon as a sentence of its own: it keeps its capital and gets a full stop if it has no end mark. */
const endSentence = (text: string) => {
  const trimmed = text.trim()
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export type ReviewStatus = 'correct' | 'partial' | 'incorrect' | 'review'

/** The status of a graded question: full marks, some marks, none, or not graded automatically. */
export function reviewStatus(item: { isCorrect: boolean; pointsEarned: number; needsReview?: boolean }): ReviewStatus {
  if (item.needsReview) return 'review'
  if (item.isCorrect) return 'correct'
  return item.pointsEarned > 0 ? 'partial' : 'incorrect'
}

const STATUS_LABEL: Record<ReviewStatus, string> = {
  correct: outcomeLabel({ correct: true }),
  partial: 'Partly correct',
  incorrect: outcomeLabel({}),
  review: 'Needs review',
}

/** "I don't know" is not a miss: nothing was attempted, so it gets a neutral mark and its own words (no amber "Not quite"). */
const statusLabel = (status: ReviewStatus, unknown: boolean, blank = false) =>
  blank ? 'Not answered' : unknown ? outcomeLabel({ idk: true }) : STATUS_LABEL[status]

function StatusIcon({ status, unknown }: { status: ReviewStatus; unknown: boolean }) {
  const common = 'size-4 shrink-0'
  // `unknown` also covers a blank: neither is a mistake, so neither gets the amber mark.
  if (unknown) return <Question aria-hidden="true" weight="fill" className={cn(common, 'text-fg-3')} />
  switch (status) {
    case 'correct':
      return <CheckCircle aria-hidden="true" weight="fill" className={cn(common, 'text-accent')} />
    case 'partial':
      return <CircleHalf aria-hidden="true" weight="fill" className={cn(common, 'text-warning')} />
    case 'review':
      return <Question aria-hidden="true" weight="fill" className={cn(common, 'text-fg-3')} />
    default:
      return <MinusCircle aria-hidden="true" weight="fill" className={cn(common, 'text-warning')} />
  }
}

export type ReviewItemProps = {
  /** The number shown to the student (1-based). */
  number: number
  questionText: string
  status: ReviewStatus
  points: number
  pointsEarned: number
  /** What the student answered; null when they left it blank. */
  studentAnswer: string | null
  /** The answer is an option the model wrote ("B. text"), so it may hold math. Typed answers are plain. */
  studentAnswerIsOption?: boolean
  /** The student pressed "I don't know": no answer on purpose, which reads differently from a blank. */
  dontKnow?: boolean
  /** Shown for wrong, partial and ungraded answers. */
  correctAnswer?: string | null
  /** "Correct answer" (the default) or "Model answer" for a written one. */
  correctLabel?: string
  /** The grader's note (short answers). */
  feedback?: string | null
  /** Why the answer is what it is (markdown). */
  explanation?: string | null
  /** The topic the question belongs to, shown as a small badge. */
  topicName?: string | null
  /** Where in the student's files the question comes from: "From notes.pdf, p. 4". */
  sources?: SourceRef[]
  /** The wrong idea the picked option stands for (a wrong multiple-choice pick), worded as a fact about the option. */
  pickedMisconception?: string | null
  /** What a written answer was graded against, with a verdict per line when the grader gave one. */
  rubric?: RubricLine[] | null
  /** Opens Ask with this question, the student's answer and the sources already written. Shown for a miss. */
  explainHref?: string | null
  /** Next to the rubric: the "Disagree" action, when the page can ask for a regrade. */
  gradeAction?: React.ReactNode
  /**
   * `row` is one of a list. `sheet` stands on a study step's sheet: the question, the student's answer and how it went on the
   * page, why and where to look in the margin beside them.
   */
  layout?: 'row' | 'sheet'
  /** The question is shown whole: it is the one the student has just answered, not one of a list. */
  whole?: boolean
  /** The row that opens this one already gives its number, outcome and points. */
  titled?: boolean
  /** What follows the answer on the page: the way on. */
  children?: React.ReactNode
  /** What follows the notes: where to look, a fresh question. */
  after?: React.ReactNode
  className?: string
}

/** Past this many characters a question is shown as two lines with a "Show full question" button. */
const QUESTION_CLAMP_CHARS = 140

const formatPoints = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

/** A label over what it names, set at the size of the page it stands on. */
function Detail({ label, large, children }: { label: string; large: boolean; children: React.ReactNode }) {
  return (
    <div>
      <dt className={large ? 'text-small text-fg-3' : 'text-small font-semibold text-fg'}>{label}</dt>
      <dd className={cn('mt-0.5', large ? 'text-body text-fg' : 'text-small leading-[22px] text-fg-2')}>{children}</dd>
    </div>
  )
}

const RUBRIC_WORDS: Record<RubricResult, string> = { met: 'Met', partly: 'Partly', not_met: 'Missing' }

function RubricMark({ result }: { result: RubricResult | null }) {
  const common = 'mt-0.5 size-4 shrink-0'
  if (result === 'met') return <CheckCircle aria-hidden="true" weight="fill" className={cn(common, 'text-accent')} />
  if (result === 'partly') return <CircleHalf aria-hidden="true" weight="fill" className={cn(common, 'text-warning')} />
  if (result === 'not_met') return <MinusCircle aria-hidden="true" weight="fill" className={cn(common, 'text-warning')} />
  // No verdict recorded: a plain bullet, the line is still what the grader looked for.
  return <span aria-hidden="true" className="mt-2 ml-1.5 mr-1 size-1 shrink-0 rounded-full bg-fg-3" />
}

/** What is missing before what is there: the first lines are the ones to act on. */
const RUBRIC_ORDER: Record<RubricResult, number> = { not_met: 0, partly: 1, met: 2 }

/** The key points a written answer is graded against. Lines the grader marked come missing first. */
function RubricLines({ rubric, number, large }: { rubric: RubricLine[]; number: number; large: boolean }) {
  const lines = rubric.some((line) => line.result !== null) ? [...rubric].sort((a, b) => (a.result ? RUBRIC_ORDER[a.result] : 3) - (b.result ? RUBRIC_ORDER[b.result] : 3)) : rubric
  return (
    <ul aria-label={`How question ${number} was graded`} className="flex flex-col gap-1.5">
      {lines.map((line, index) => (
        <li key={index} className={cn('flex items-start gap-2', large ? 'text-body text-fg' : 'text-small leading-[22px] text-fg-2')}>
          <RubricMark result={line.result} />
          <span className="min-w-0 flex-1">
            <MathText>{line.text}</MathText>
          </span>
          {line.result ? <span className="shrink-0 text-caption leading-[22px] text-fg-2">{RUBRIC_WORDS[line.result]}</span> : null}
        </li>
      ))}
    </ul>
  )
}

/**
 * One graded question: the question, the student's answer, how it went and what was missing, the correct (or model)
 * answer when it was not fully right, then why, where to look, and a way to ask about it. Shared by the mock exam results and
 * the quiz review.
 */
export function ReviewItem({
  number,
  questionText,
  status,
  points,
  pointsEarned,
  studentAnswer,
  studentAnswerIsOption,
  dontKnow,
  correctAnswer,
  correctLabel = 'Correct answer',
  feedback,
  explanation,
  topicName,
  sources,
  pickedMisconception,
  rubric,
  explainHref,
  gradeAction,
  layout = 'row',
  whole = false,
  titled = false,
  children,
  after,
  className,
}: ReviewItemProps) {
  const showKey = status !== 'correct'
  const blocks = stemHasBlocks(questionText)
  const unknown = !!dontKnow && !studentAnswer && status === 'incorrect'
  // Nothing was written or picked, and not on purpose: not a wrong answer either.
  const blank = !dontKnow && !studentAnswer && status === 'incorrect'
  // A long question is the same text the student just answered: one tap shows all of it, the rest of the card is the new information.
  const longQuestion = !whole && (questionText.length > QUESTION_CLAMP_CHARS || blocks)
  const [questionOpen, setQuestionOpen] = React.useState(false)
  const questionId = React.useId()
  const onSheet = layout === 'sheet'

  const verdict = (
    <p className="flex min-w-0 items-center gap-2 text-body-strong text-fg">
      <StatusIcon status={status} unknown={unknown || blank} />
      {statusLabel(status, unknown, blank)}
    </p>
  )
  const score = (
    <span className="shrink-0 tabular text-small text-fg-3">
      {formatPoints(pointsEarned)} of {formatPoints(points)} {points === 1 ? 'pt' : 'pts'}
    </span>
  )
  const question = (
    <div className="flex min-w-0 items-start text-fg">
      {/* As wide for "1" as for "10": the question, the answer and the verdict under it share one left edge. */}
      <span className={cn('tabular text-fg-3', whole || titled ? 'sr-only' : 'w-6 shrink-0 text-body')}>{number}</span>
      <div className="min-w-0 flex-1">
        <div
          id={questionId}
          className={cn(
            // Whole, it is set as it was when it was asked.
            !whole ? 'text-body-strong' : stemIsLong(questionText) ? 'text-[17px] font-medium leading-[27px]' : 'text-pretty text-question',
            longQuestion &&
              !questionOpen &&
              // Two whole lines, never a sliver of the third: plain text is clamped by line; a question with blocks
              // (a list, a formula) is cut by height and fades out over its last line instead.
              (blocks ? 'max-h-[3.25rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_45%,transparent)]' : 'line-clamp-2')
          )}
        >
          {blocks ? <QuestionText compact={!whole}>{questionText}</QuestionText> : <MathText>{questionText}</MathText>}
        </div>
        {longQuestion ? (
          <button
            type="button"
            aria-expanded={questionOpen}
            aria-controls={questionId}
            onClick={() => setQuestionOpen((open) => !open)}
            className="mt-1 inline-flex min-h-6 items-center rounded-chip text-small font-normal text-fg-2 underline-offset-2 hover:text-fg hover:underline pointer-coarse:min-h-11"
          >
            {questionOpen ? 'Hide full question' : 'Show full question'}
          </button>
        ) : null}
      </div>
    </div>
  )
  // The student's own words are the only blue on the page; an option they picked is Margins' text, so it is not.
  const answer = (
    <div className={cn(!whole && !titled && 'pl-6')}>
      <p className="text-small text-fg-3">Your answer</p>
      <div className="mt-0.5">
        {studentAnswer ? (
          <span className={cn('whitespace-pre-wrap break-words', whole ? 'text-[17px] leading-7' : 'text-body', studentAnswerIsOption ? 'text-fg' : 'text-ink')}>
            {studentAnswerIsOption ? <MathText>{studentAnswer}</MathText> : studentAnswer}
          </span>
        ) : (
          // A blank is not an answer, and "I don't know" is one the student chose: each says so.
          <span className="text-body text-fg-2">{dontKnow ? <>I don&apos;t know</> : 'Left blank'}</span>
        )}
      </div>
    </div>
  )
  const lines = rubric ?? []
  const marked = lines.some((line) => line.result !== null)
  // What the answer was graded against: a written answer has a rubric, or at least its grader's note.
  const written = lines.length > 0
  const why = showKey ? explanation : null
  const key = showKey ? correctAnswer : null
  const mixUp = showKey ? pickedMisconception : null
  // First what was missing, then the answer that has it.
  const result =
    feedback || mixUp || marked || key ? (
      <>
        {feedback ? (
          <p className={cn('whitespace-pre-wrap break-words', onSheet ? 'text-body text-fg' : 'text-small leading-[22px] text-fg-2')}>
            <MathText>{feedback}</MathText>
          </p>
        ) : null}
        {mixUp ? (
          <p className={cn('whitespace-pre-wrap break-words', onSheet ? 'text-body text-fg' : 'text-small leading-[22px] text-fg-2')}>
            Your pick fits a common mix-up: <MathText>{endSentence(mixUp)}</MathText>
          </p>
        ) : null}
        {marked ? <RubricLines rubric={lines} number={number} large={onSheet} /> : null}
        {key ? (
          <dl>
            <Detail label={correctLabel} large={onSheet}>
              <span className="whitespace-pre-wrap break-words text-fg">
                <MathText>{key}</MathText>
              </span>
            </Detail>
          </dl>
        ) : null}
      </>
    ) : null
  const whyText = why ? (
    <LazyMarkdown variant="compact" className="text-small! leading-[22px]! text-fg-2!">
      {why}
    </LazyMarkdown>
  ) : null
  const notes = (
    <>
      {written ? (
        // The model answer already says most of this again, so it waits behind one line.
        <details className="group/why">
          <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
            {marked ? (why ? 'Why, and how it was scored' : 'How it was scored') : why ? 'Why, and what the grader looked for' : 'What the grader looked for'}
            <CaretDown aria-hidden="true" className="size-3.5 transition-transform duration-180 group-open/why:rotate-180" />
          </summary>
          <div className="mt-1.5 flex flex-col gap-3">
            {whyText}
            {marked ? null : <RubricLines rubric={lines} number={number} large={false} />}
            <p className="text-caption font-normal text-fg-2">
              Scored <span className="tabular">{formatPoints(pointsEarned)}</span> of <span className="tabular">{formatPoints(points)}</span> for the whole answer. The grader
              gives one score, not one per line.
            </p>
          </div>
        </details>
      ) : whyText ? (
        <dl>
          <Detail label="Why" large={false}>
            {whyText}
          </Detail>
        </dl>
      ) : null}
      {gradeAction ? <div>{gradeAction}</div> : null}
      {sources && sources.length > 0 ? <SourceLine sources={sources} /> : null}
      {after}
      {/* A blank has no mistake to explain. */}
      {explainHref && studentAnswer && (status === 'partial' || status === 'incorrect') ? (
        <div>
          <Button asChild size="sm" variant="secondary" icon={<ChatCircleText />}>
            <Link href={explainHref}>Explain this mistake</Link>
          </Button>
        </div>
      ) : null}
    </>
  )
  const topic = topicName ? <p className="text-small text-fg-3">{topicName}</p> : null

  if (onSheet) {
    return (
      // What follows the answer keeps its place under it beside the margin, and comes after the notes where they stack.
      <li className={cn(sheet.step.row, 'group/item lg:grid-rows-[auto_1fr]', className)}>
        <div className={sheet.step.print}>
          <div className="flex flex-col gap-4 border-t border-border py-6 group-first/item:border-t-0 group-first/item:pt-0">
            {topic}
            {question}
            {answer}
            {/* The verdict and what was missing stand under the answer they are about; the margin says why and where to look. */}
            <div className={cn('flex max-w-measure flex-col gap-3', !whole && !titled && 'pl-6')}>
              <div className="flex items-center gap-3">
                {verdict}
                {score}
              </div>
              {result}
            </div>
          </div>
        </div>
        <div className={cn(sheet.step.margin, 'flex flex-col gap-3.5 max-lg:mb-8 max-lg:mt-0 max-lg:empty:hidden lg:row-span-2 lg:py-6 lg:group-first/item:pt-0')}>{notes}</div>
        {children ? <div className={sheet.step.print}>{children}</div> : null}
      </li>
    )
  }
  return (
    <li className={cn('flex flex-col gap-3 border-b border-border py-5 first:pt-0 last:border-b-0', className)}>
      {titled ? null : (
        <div className="flex items-center justify-between gap-3">
          {verdict}
          {score}
        </div>
      )}
      {topic}
      {question}
      {answer}
      <div className={cn('flex max-w-measure flex-col gap-3.5 empty:hidden', !titled && 'pl-6')}>
        {result}
        {notes}
      </div>
      {children}
    </li>
  )
}
