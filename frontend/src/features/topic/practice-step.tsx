'use client'

import { asTitle } from '@/lib/format'
import { formatPages } from '@/lib/topics/sources'
import * as React from 'react'
import { CaretDown, CheckCircle } from '@phosphor-icons/react/dist/ssr'
import { CheckAnswerButton } from '@/components/learning/check-answer-button'
import { Note } from '@/components/learning/note'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { sheet } from '@/components/ui/margin-sheet'
import { MathText } from '@/components/ui/math-text'
import { QuestionRenderer } from '@/components/ui/question-renderer'
import { Textarea } from '@/components/ui/textarea'
import { ExpectedMiss } from '@/features/learning/expected-miss'
import { statusLabel, useServerDraft } from '@/features/learning/use-server-draft'
import { outcomeLabel, withoutVerdict } from '@/lib/learning/outcome-words'
import type { HelpAfterMiss } from '@/lib/learning/instruction-server'
import { AUTHORED_HINT_RUNG, availableHints } from '@/lib/learning/practice-evidence'
import { cn } from '@/lib/utils'
import { HintLadder } from './hint-ladder'
import { withOnward } from './onward'
import { answerText, choicesOf, missNote } from './practice-check'
import { isPositionId, type PracticeProgress } from './practice-keys'
import { ConfirmPanel, TalkOffer, TutorActions, TutorThread, useStepTutor, type StepTutorConfig } from './practice-tutor'
import { StepActions } from './step-actions'
import { useOptionalTopic } from './topic-provider'
import type { PracticeProblem, PracticeStep } from './types'
import { problemDone, problemSolved, stepFailedFirstTry, stepKeys, stepStatus, type Feedback } from './practice-state'

/**
 * What a miss points to (spec 18.3): the pages where the concepts are covered, the short explanation, an easier step. Needs no
 * model. Each leads back to this problem.
 */
const helpLinks = (help: HelpAfterMiss | null, topicId: string, problemId: string): { key: string; href: string; label: string }[] => {
  if (!help) return []
  const { pointers, explainer, easierStep } = help
  return [
    ...pointers.map((pointer) => ({
      key: pointer.conceptId,
      href: pointer.href,
      label: `Re-read ${asTitle(pointer.conceptName)}${pointer.page !== null ? `, ${formatPages(pointer.page, null, pointer.unit)}` : ''}`,
    })),
    ...(explainer ? [{ key: 'explainer', href: explainer.href, label: explainer.ready ? 'Read a short explanation' : 'Get a short explanation' }] : []),
    ...(easierStep && easierStep.kind !== 'easier_problem' ? [{ key: 'easier', href: easierStep.href, label: easierStep.label }] : []),
  ].map((link) => ({ ...link, href: withOnward(link.href, topicId, { view: 'practice', problemId }) }))
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

type StepDraft = { answer: string; working: string; title: string }

/** A stored draft of this problem's step. Under a position it is this problem's only when it says so. */
function parseStepDraft(raw: unknown, problemId: string, title: string): StepDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const { answer, working, title: stored } = raw as Record<string, unknown>
  if (isPositionId(problemId) && stored !== title) return null
  return typeof answer === 'string' && typeof working === 'string' ? { answer, working, title } : null
}

/**
 * The question, the answer control for the step's type, the verdict right under it, Check and "I don't know" on the left, what to read
 * in the margin, and the hint ladder under the answer. The tutor and Show answer wait behind one button below it.
 */
export function ActiveStep({
  step,
  feedback,
  onCheck,
  onDontKnow,
  onTryAgain,
  onReveal,
  attempted,
  missed,
  rung,
  onHint,
  onNext,
  isLast,
  label,
  tutorConfig,
  onHelp,
  onMissHelp,
}: {
  step: PracticeStep
  feedback: Feedback['kind'] | null
  /** Records the check and says whether the answer was right. */
  onCheck: (answer: string) => boolean
  /** "I don't know": the step's first check, wrong. */
  onDontKnow: () => void
  onTryAgain: () => void
  onReveal: () => void
  /** The step has a checked answer, from this visit or an earlier one. */
  attempted: boolean
  /** The step has a recorded miss (a wrong check or an "I don't know"), from this visit or an earlier one: the help stays open. */
  missed: boolean
  /** The highest rung used on this step so far, from this visit or an earlier one. */
  rung: number
  /** A hint was opened at this rung (it is remembered, and the step then does not count towards the score). */
  onHint: (rung: number) => void
  onNext: () => void
  isLast: boolean
  /** "Step 2 of 4", over the question. */
  label?: string
  tutorConfig: StepTutorConfig
  /** The tutor gave help up to this rung (a reply above orient, or the worked example): the step is recorded at its level. */
  onHelp: (rung: number) => void
  /** What to read after a miss, once the server has said (the problem's closing line uses it). */
  onMissHelp: (help: HelpAfterMiss) => void
}) {
  const [answer, setAnswer] = React.useState('')
  const [working, setWorking] = React.useState('')
  // Why the last check missed, when that can be told for certain from the answer itself.
  const [note, setNote] = React.useState<string | null>(null)
  // The verdict of the last check stays beside the answer while the student tries again.
  const [lastMiss, setLastMiss] = React.useState(false)
  const missFeedback = feedback === 'incorrect' || feedback === 'idk'
  const [helpOpen, setHelpOpen] = React.useState(false)
  const [workingOpen, setWorkingOpen] = React.useState(false)
  const helpId = React.useId()
  const tutor = useStepTutor(tutorConfig, { onHelp })
  const workingId = React.useId()
  const inputRef = React.useRef<HTMLInputElement>(null)
  const nextRef = React.useRef<HTMLButtonElement>(null)
  const retryRef = React.useRef<HTMLButtonElement>(null)

  // The answer and the working are a draft that follows the student across reloads and devices (spec 18.7).
  const projectId = useOptionalTopic()?.courseId ?? null
  const draftKey = tutor.contentId ? `${tutor.contentId}:${tutorConfig.problemId}:${tutorConfig.stepIndex}` : null
  const title = tutorConfig.problemTitle.slice(0, 300)
  const draft = useServerDraft<StepDraft>('practice', draftKey, { projectId, parse: (raw) => parseStepDraft(raw, tutorConfig.problemId, title) })
  const seeded = React.useRef(false)
  React.useEffect(() => {
    if (seeded.current || !draftKey || draft.status === 'loading') return
    seeded.current = true
    if (!draft.value) return
    const stored = draft.value
    // The draft arrives after the first render; what the student has typed since is kept.
    /* eslint-disable react-hooks/set-state-in-effect */
    setAnswer((current) => current || stored.answer)
    setWorking((current) => current || stored.working)
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [draft.status, draft.value, draftKey])
  const keep = (nextAnswer: string, nextWorking: string) => {
    if (!nextAnswer.trim() && !nextWorking.trim()) void draft.clear()
    else draft.set({ answer: nextAnswer, working: nextWorking, title })
  }
  const changeAnswer = (value: string) => {
    setAnswer(value)
    keep(value, working)
  }
  const changeWorking = (value: string) => {
    setWorking(value)
    keep(answer, value)
  }

  const missHelp = React.useRef(onMissHelp)
  React.useEffect(() => {
    missHelp.current = onMissHelp
  })
  React.useEffect(() => {
    if (tutor.help) missHelp.current(tutor.help)
  }, [tutor.help])

  const toLearn = helpLinks(tutor.help, tutorConfig.topicId, tutorConfig.problemId)
  const choices = choicesOf(step)
  const answerWords = answerText(step)
  const locked = feedback === 'correct' || feedback === 'revealed'
  // The alert's title is the verdict, so a sentence that opens with it again is shown from its second word on.
  const feedbackRight = withoutVerdict(step.feedbackCorrect)
  const feedbackWrong = withoutVerdict(step.feedbackIncorrect)
  // Content from before hint rungs has the connect hint only. A hint is open once the step's stored
  // rung has reached it, so the hints stay open after a reload and the answer gate reads the same rung.
  const available = availableHints(step.hints)
  const opened = available.filter((index) => rung >= AUTHORED_HINT_RUNG[index])
  // Connect, Structure and Show answer wait for one attempt (spec 18.4); locate is open from the start.
  const canReveal = attempted
  const failedFirstTry = stepFailedFirstTry({ checks: tutor.checks, rung, dontKnow: tutor.dontKnow, twoOption: choices?.options.length === 2 })

  React.useEffect(() => {
    if (feedback === 'correct' || feedback === 'revealed') nextRef.current?.focus()
    else if (feedback === 'incorrect' || feedback === 'idk') retryRef.current?.focus()
  }, [feedback])

  function submit(event: React.FormEvent) {
    event.preventDefault()
    // Enter in the box does what the main button says.
    if (missFeedback) return tryAgain()
    if (!answer.trim() || feedback) return
    const correct = onCheck(answer)
    setNote(correct ? null : missNote(step, answer))
    setLastMiss(!correct)
    if (correct) void draft.clear()
    tutor.noteCheck(answer, correct)
  }

  function dontKnow() {
    if (feedback || attempted) return
    setNote(null)
    tutor.noteDontKnow()
    onDontKnow()
  }

  function tryAgain() {
    setAnswer('')
    keep('', working)
    onTryAgain()
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  function reveal() {
    tutor.noteReveal()
    void draft.clear()
    onReveal()
  }

  function openHint(index: number) {
    onHint(AUTHORED_HINT_RUNG[index])
    tutor.noteHint(index as 0 | 1 | 2)
  }

  const afterIdk = `${sentence([toLearn.length > 0 ? 'read where it is covered' : null, available.length > opened.length ? 'open a hint' : null].filter(Boolean).join(' or ') || 'look at the step again')}, then try it.`
  const draftStatus = statusLabel(draft.status)
  // The working is one line under the answer until it is wanted (or already written).
  const workingShown = workingOpen || working.trim() !== ''
  // Show answer and the tutor are behind one button, so a wrong answer does not open a wall of options.
  // It opens by itself once the tutor is in use.
  const helpShown = helpOpen || tutor.turns.length > 0 || tutor.pending !== null

  return (
    // The margin stands beside both blocks of the left column; the second row takes the height it needs, so the first keeps its own.
    <form onSubmit={submit} noValidate className={cn(sheet.step.row, 'lg:grid-rows-[auto_1fr]')}>
      <div className={cn(sheet.step.print, 'flex flex-col gap-4')}>
        {label ? <p className="-mb-2 text-small text-fg-3 tabular">{label}</p> : null}
        {choices ? (
          <QuestionRenderer
            question={{
              question_type: 'multiple_choice',
              question_text: choices.stem || 'Choose the answer.',
              options: choices.options,
              points: 0,
            }}
            value={answer}
            onChange={changeAnswer}
            disabled={!!feedback}
            verdict={feedback === 'correct' ? 'right' : feedback === 'incorrect' ? 'wrong' : null}
            showPoints={false}
            size="step"
          />
        ) : (
          <>
            <LazyMarkdown variant="question">{step.question}</LazyMarkdown>
            <Input
              ref={inputRef}
              aria-label="Your answer"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode={step.answerType === 'numeric' ? 'decimal' : 'text'}
              placeholder={step.answerType === 'multiple_choice' ? 'Type the letter or the answer' : 'Your answer'}
              value={answer}
              disabled={locked}
              // After a miss the answer stands as it was given until "Try again" starts the next try; a click in the box is the same.
              readOnly={missFeedback}
              onClick={missFeedback ? tryAgain : undefined}
              onChange={(event) => changeAnswer(event.target.value)}
              className="text-ink"
              containerClassName="max-w-sm"
            />
          </>
        )}

        {/* The verdict stands with the answer it is about; the margin holds what to read next. */}
        <div role="status" className="max-w-[62ch] empty:-mt-4">
          {feedback === 'correct' ? (
            <Note mark="right" title={outcomeLabel({ correct: true })}>
              {feedbackRight ? <LazyMarkdown variant="compact" className={VERDICT_TEXT}>{feedbackRight}</LazyMarkdown> : null}
            </Note>
          ) : feedback === 'idk' ? (
            // Not knowing is a fine answer: never the word or the mark of a wrong one.
            <Note title="You don't know this one yet">
              <p className="text-body">{afterIdk}</p>
              <div className="mt-1 empty:hidden">
                <ExpectedMiss surface="practice_miss" />
              </div>
            </Note>
          ) : feedback === 'revealed' ? (
            <Note title="The answer is shown, so this step won't count as solved.">
              <p className="text-body-strong text-fg">
                <MathText>{answerWords}</MathText>
              </p>
            </Note>
          ) : feedback === 'incorrect' || lastMiss ? (
            <Note mark="notYet" title={feedback ? outcomeLabel({}) : `${outcomeLabel({})} (your last try)`}>
              {feedbackWrong ? <LazyMarkdown variant="compact" className={VERDICT_TEXT}>{feedbackWrong}</LazyMarkdown> : <p className="text-body">That is not the answer.</p>}
              {note ? <p className="mt-1 text-body">{note}</p> : null}
              <div className="mt-1 empty:hidden">
                <ExpectedMiss surface="practice_miss" />
              </div>
            </Note>
          ) : null}
        </div>

        {!locked ? (
          <div className="-mt-2 flex flex-col gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={workingShown}
              aria-controls={workingId}
              className="-ml-2.5 self-start pointer-coarse:min-h-11"
              onClick={() => setWorkingOpen((current) => !current)}
            >
              <span className="inline-flex items-center gap-1">
                Your working (optional)
                <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', workingShown && 'rotate-180')} />
              </span>
            </Button>
            <div id={workingId} hidden={!workingShown} className="flex flex-col gap-1.5">
              <Textarea
                rows={2}
                value={working}
                aria-label="Your working (optional)"
                placeholder="Write down how you are thinking about this step"
                className="text-ink"
                onChange={(event) => changeWorking(event.target.value)}
              />
              {draftStatus && (working.trim() || answer.trim()) ? <span className="text-small text-fg-3">{draftStatus}</span> : null}
            </div>
          </div>
        ) : null}

        <StepActions>
          {!feedback ? (
            <>
              <CheckAnswerButton type="submit" size="lg" variant="primary" disabled={!answer.trim()} picked={choices !== null}>
                Check
              </CheckAnswerButton>
              {!attempted ? (
                <Button size="lg" variant="ghost" onClick={dontKnow}>
                  I don&apos;t know
                </Button>
              ) : null}
            </>
          ) : missFeedback ? (
            <Button ref={retryRef} size="lg" variant="primary" onClick={tryAgain}>
              Try again
            </Button>
          ) : (
            <Button ref={nextRef} size="lg" variant="primary" onClick={onNext}>
              {isLast ? 'Finish' : 'Next step'}
            </Button>
          )}
        </StepActions>
      </div>

      <div className={cn(sheet.step.margin, 'max-lg:empty:hidden lg:row-span-2')}>
        {feedback === 'correct' && step.explanation ? (
          // The confirmation beside the answer says it was right; the worked answer waits behind a click, so a right answer
          // is not told twice (steps written before the two fields had separate jobs repeat each other).
          <details className="group text-small text-fg-2">
            <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 rounded-chip hover:text-fg pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
              See the worked explanation
              <CaretDown aria-hidden="true" className="size-3.5 transition-transform duration-180 group-open:rotate-180" />
            </summary>
            <LazyMarkdown variant="compact" className={cn('mt-1', NOTE_TEXT)}>
              {step.explanation}
            </LazyMarkdown>
          </details>
        ) : feedback === 'revealed' && step.explanation ? (
          <Note title="Why">
            <LazyMarkdown variant="compact" className={NOTE_TEXT}>
              {step.explanation}
            </LazyMarkdown>
          </Note>
        ) : missed && !locked && toLearn.length > 0 ? (
          <Note title={outcomeLabel({ idk: true })}>
            <ul className="flex flex-col gap-1">
              {toLearn.map((link) => (
                <li key={link.key}>
                  <a href={link.href} className="text-accent underline underline-offset-2 hover:text-accent-hover pointer-coarse:inline-block pointer-coarse:py-1">
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          </Note>
        ) : null}
      </div>

      {locked ? (
        feedback === 'correct' && rung >= 1 ? (
          <div className={cn(sheet.step.print, 'pt-8')}>
            <ConfirmPanel tutor={tutor} />
          </div>
        ) : null
      ) : (
        <div className={cn(sheet.step.print, 'flex flex-col gap-4 pt-8')}>
          <HintLadder hints={step.hints} available={available} opened={opened} attempted={attempted} failedFirstTry={failedFirstTry} onOpen={openHint} />

          <TutorThread turns={tutor.turns} pending={tutor.pending} live={tutor.live} />

          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-2">
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={helpShown}
                aria-controls={helpId}
                className="-ml-2.5 pointer-coarse:min-h-11"
                onClick={() => setHelpOpen((current) => !current)}
              >
                <span className="inline-flex items-center gap-1">
                  {missed || missFeedback ? 'More help' : 'Get help'}
                  <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', helpShown && 'rotate-180')} />
                </span>
              </Button>
              {tutor.offerVisible && !helpShown ? <span className="text-small text-fg-2">The tutor can talk it through with you.</span> : null}
            </div>
            <div id={helpId} hidden={!helpShown} className="flex flex-col gap-4">
              {/* The tutor's offer to talk it through (after two wrong checks) lives here, with the rest of the help. */}
              <TalkOffer tutor={tutor} working={working} />
              {canReveal ? (
                <div>
                  <Button variant="secondary" size="sm" className="pointer-coarse:min-h-11" onClick={reveal}>
                    Show answer
                  </Button>
                </div>
              ) : null}
              <TutorActions
                tutor={tutor}
                working={working}
                failedFirstTry={failedFirstTry}
                onSent={() => {
                  setWorking('')
                  keep(answer, '')
                }}
              />
            </div>
          </div>
        </div>
      )}
    </form>
  )
}

const NOTE_TEXT = 'text-small! leading-[22px]! text-fg-2!'
const VERDICT_TEXT = 'text-body! text-fg-2!'

/** After a problem with a wrong check: an optional line on what went wrong. Saved when the box loses focus. */
export function TrippedUp({ saved, onSave }: { saved: string; onSave: (answer: string) => void }) {
  const [draft, setDraft] = React.useState(saved)
  const id = React.useId()
  return (
    <div className="mt-8 flex max-w-md flex-col gap-1.5">
      <label htmlFor={id} className="text-small text-fg-2">
        What tripped you up? (optional)
      </label>
      <Input
        id={id}
        autoComplete="off"
        value={draft}
        maxLength={300}
        placeholder="One line is enough"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => draft.trim() !== saved && onSave(draft.trim())}
      />
    </div>
  )
}

/** A step that is done, as one line: how it ended and its answer. */
export function DoneStep({ number, status, answer }: { number: number; status: 'solved' | 'revealed'; answer: string }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-6 py-2">
      <p className="flex shrink-0 items-center gap-2 text-small text-fg-2">
        {status === 'solved' ? <CheckCircle aria-hidden="true" weight="fill" className="size-4 text-accent" /> : null}
        <span className="tabular">Step {number}</span>
        {status === 'solved' ? <span className="sr-only">Solved</span> : <span className="text-fg-3">Answer shown</span>}
      </p>
      <p className="min-w-0 break-words text-right text-body text-fg">
        <MathText>{answer}</MathText>
      </p>
    </div>
  )
}

/** The problems of the topic, a row each, under the one being worked on. */
export function ProblemList({
  problems,
  progress,
  current,
  onSelect,
}: {
  problems: PracticeProblem[]
  progress: PracticeProgress
  /** The problem on screen, or null when the list is all there is. */
  current: number | null
  onSelect: (index: number) => void
}) {
  return (
    <nav aria-label="Problems">
      <ul className="border-t border-border">
        {problems.map((problem, index) => {
          const statuses = stepKeys(problem).map((key) => stepStatus(progress, key))
          const solved = problemSolved(progress, problem)
          const begun = statuses.some((status) => status !== 'open')
          const state = solved
            ? 'Solved'
            : problemDone(progress, problem)
              ? 'Done'
              : begun
                ? `${statuses.filter((status) => status !== 'open').length} of ${statuses.length} steps`
                : index === current
                  ? 'You are here'
                  : 'Not started'
          return (
            <li key={problem.id} className="border-b border-border">
              <button
                type="button"
                aria-current={index === current ? 'true' : undefined}
                onClick={() => onSelect(index)}
                className={cn('group flex min-h-12 w-full items-center gap-3 rounded-chip py-2.5 text-left text-body text-fg', index === current && 'font-semibold')}
              >
                <span className="w-4 shrink-0 text-small font-normal text-fg-3 tabular">
                  <span className="sr-only">Problem </span>
                  {index + 1}
                </span>
                <MathText className="min-w-0 flex-1 decoration-border-strong underline-offset-[3px] group-hover:underline">{problem.title}</MathText>
                <span className="shrink-0 pl-3 text-small font-normal text-fg-3">{state}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
