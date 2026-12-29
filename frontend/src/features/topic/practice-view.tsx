'use client'

import { formatPages } from '@/lib/topics/sources'
import { useFocusRequest } from '@/lib/hooks/use-focus'
import * as React from 'react'
import Link from 'next/link'
import { CaretDown } from '@phosphor-icons/react/dist/ssr'
import { SourceLine } from '@/components/learning/source-link'
import { ExpectedMiss } from '@/features/learning/expected-miss'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { sheet, topicSheet } from '@/components/ui/margin-sheet'
import { MathText } from '@/components/ui/math-text'
import { asTitle } from '@/lib/format'
import { useAiStatus } from '@/features/ai/ai-status'
import { exampleOffer, type ExamplesState } from '@/lib/learning/example-offer'
import type { HelpAfterMiss } from '@/lib/learning/instruction-server'
import { difficultyRank, nextPracticeProblem, type PracticeProblemState } from '@/lib/learning/practice-next'
import { cn } from '@/lib/utils'
import { ConceptChip } from './concept-chip'
import { GenerateOptions } from './generation-ui'
import { answerText, checkPracticeAnswer } from './practice-check'
import { practiceStart, withOnward, type Onward } from './onward'
import { NextToday } from '@/features/learning/next-today'
import { problemName } from './practice-keys'
import { usePracticeProgress } from './practice-progress'
import { useActivityInProgress, useAttemptFocus, useOptionalTopic } from './topic-provider'
import type { PracticeContent, PracticeProblem, PracticeStep } from './types'
import { ActiveStep, DoneStep, ProblemList, TrippedUp } from './practice-step'
import { StepActions } from './step-actions'
import { lastProblemOf, problemDone, problemStates, stepKeys, stepStatus, type Feedback } from './practice-state'

/**
 * Practice: one problem at a time, worked a step at a time. The step on screen is the only open one: those before it are a line
 * each with their answer, those after it are a count. Answers are checked here in the
 * browser. Solved steps, answers shown and hints used are remembered in the browser and stored on the
 * server (see practice-progress.ts), so they follow the student across devices.
 */
export function PracticeView({
  topicId,
  practice,
  examplesState,
  passageConceptIds,
  startAt,
}: {
  topicId: string
  practice: PracticeContent
  examplesState: ExamplesState
  /** The concepts with a passage in the reader to go back to (`conceptPassages`). */
  passageConceptIds: string[]
  /** `?problem=`: what a detour out of practice leads back to (`practiceStart`). */
  startAt?: string
}) {
  const problems = practice.items
  const { progress, rejected, rejections, dismissRejected, recordCheck, markDontKnow, markRevealed, markHinted, setTrippedUp, clear } = usePracticeProgress(topicId, problems)
  const courseId = useOptionalTopic()?.courseId ?? null
  // What to read after a miss, by step (spec 18.3): the closing line of a problem with nothing solved points to it.
  const [helps, setHelps] = React.useState<Record<string, HelpAfterMiss>>({})
  const [picked, setPicked] = React.useState<number | null>(null)
  const [shown, setShown] = React.useState<(Feedback & { rejections: number }) | null>(null)
  // Feedback from before the server refused a save is stale: the progress went back to the server's state.
  const feedback = shown && shown.rejections === rejections ? shown : null
  const setFeedback = (next: Feedback | null) => setShown(next && { ...next, rejections })

  const firstOpenProblem = problems.findIndex((problem) => !problemDone(progress, problem))
  // Read on each render: the progress that says a problem is finished arrives after the first one. Once the student has picked, the address is spent.
  const start = picked === null ? practiceStart(startAt, problems.map((item) => ({ id: item.id, title: item.title, done: problemDone(progress, item) }))) : null
  // No problem was fit to recommend, or the one to come back to is gone or finished: the student picks from the list before any opens.
  const [choose, setChoose] = React.useState(false)
  const choosing = (choose || start === 'choose') && firstOpenProblem >= 0
  // Until the student picks one, start at the problem the address asks for, else where they left off.
  const problemIndex = Math.min(picked ?? (start && start !== 'choose' ? start.index : null) ?? Math.max(0, firstOpenProblem), problems.length - 1)
  const problem = problems[problemIndex]
  const keys = stepKeys(problem)
  const statuses = keys.map((key) => stepStatus(progress, key))

  const feedbackIndex = feedback ? keys.indexOf(feedback.key) : -1
  const firstOpenStep = statuses.indexOf('open')
  const activeIndex = feedbackIndex >= 0 ? feedbackIndex : firstOpenStep >= 0 ? firstOpenStep : problem.steps.length
  const complete = activeIndex >= problem.steps.length
  // The names of the ideas are often the answers ("BFS" beside four choices), so they wait for the end of the problem.
  const concepts = complete ? problem.keyConcepts : []
  const stepsAhead = Math.max(0, problem.steps.length - activeIndex - 1)

  const allKeys = problems.flatMap((item) => stepKeys(item))
  const solvedTotal = allKeys.filter((key) => progress.solved.includes(key)).length
  // The header's progress and the next-activity card are read again after each save reaches the server
  // (PracticeProgressSync), not here: a refresh at the check ran before the save and showed the figure from a step back.
  const underWay = feedback !== null || statuses.some((status) => status !== 'open') || keys.some((key) => progress.attempted.includes(key) || (progress.rungs[key] ?? 0) > 0)
  // Work under way (a step checked, a hint or the answer opened): the next-activity card waits. Once the student has begun it stays
  // away until every problem is done; it used to come back at the start of each problem and leave again at the first check.
  const [begun, setBegun] = React.useState(false)
  if (underWay && !begun) setBegun(true)
  const allDone = problems.every((item) => problemDone(progress, item))
  useActivityInProgress(begun && !allDone)
  // A problem with a step still to do is an attempt: on a phone the topic's header and path give way to a small bar with Exit.
  // The closing line of a problem (Problem complete) is a result, and keeps the whole path.
  useAttemptFocus(!complete && !choosing, { status: problem.steps.length > 1 ? `Practice, ${Math.min(activeIndex, problem.steps.length - 1) + 1} of ${problem.steps.length}` : 'Practice' })
  const [aboutOpen, setAboutOpen] = React.useState(false)
  const aboutId = React.useId()

  // Once the student works on a problem it stays on screen when its last step is done, so its closing line and the choice of
  // the next problem are seen; without this the view would move on to the next open problem at once.
  const pin = () => setPicked((current) => current ?? problemIndex)

  // The button that was pressed goes with the step or the problem it belonged to: the student lands on what took its place.
  const focus = useFocusRequest()

  function select(index: number) {
    setChoose(false)
    setPicked(Math.max(0, Math.min(problems.length - 1, index)))
    setFeedback(null)
    focus.request('problem')
  }

  function onDontKnow(key: string) {
    pin()
    markDontKnow(key)
    setFeedback({ key, kind: 'idk' })
  }

  function onCheck(step: PracticeStep, key: string, answer: string) {
    const correct = checkPracticeAnswer(step, answer)
    pin()
    recordCheck(key, correct)
    setFeedback({ key, kind: correct ? 'correct' : 'incorrect' })
    return correct
  }

  if (choosing) {
    return (
      <div data-sheet="" className={topicSheet}>
        <div className={sheet.step.row}>
          <div className={cn(sheet.step.print, 'pb-16')}>
            <h2 ref={focus.register('choose')} className="mb-4 text-title text-fg outline-none">Choose a problem</h2>
            <ProblemList problems={problems} progress={progress} current={null} onSelect={select} />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div data-sheet="" className={topicSheet}>
      {rejected ? (
        <div className={cn(sheet.step.row, 'mb-6')}>
          <InlineAlert
            className={sheet.step.print}
            tone="danger"
            title="That change could not be saved."
            action={
              <Button size="sm" variant="ghost" className="text-current" onClick={dismissRejected}>
                Dismiss
              </Button>
            }
          >
            This page now shows your last saved progress.
          </InlineAlert>
        </div>
      ) : null}

      <div className={sheet.step.row}>
        <div className={sheet.step.print}>
          <h2 ref={focus.register('problem')} className="text-fg outline-none">
            {/* "Problem 1 of 1" says nothing, so it only shows when there is a choice. */}
            {problems.length > 1 ? (
              <span className="mb-2 block text-small font-normal text-fg-3 tabular">
                Problem {problemIndex + 1} of {problems.length}
                <span className="sr-only">: </span>
              </span>
            ) : null}
            <MathText className="block max-w-[36ch] text-pretty text-title">{problem.title}</MathText>
          </h2>
          {problem.problem ? (
            <div className="mt-3">
              <LazyMarkdown variant="question">{problem.problem}</LazyMarkdown>
            </div>
          ) : null}
        </div>
        {/* The problem's kind, time and source are one folded line beside it: the problem and its steps come first. */}
        {problem.difficulty || concepts.length > 0 || problem.minutes || problem.sources.length > 0 ? (
          <div className="in-margin min-w-0 max-lg:mt-1 lg:col-start-2 lg:pl-7">
            <button
              type="button"
              aria-expanded={aboutOpen}
              aria-controls={aboutId}
              onClick={() => setAboutOpen((current) => !current)}
              className="inline-flex min-h-8 items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11"
            >
              About this problem
              <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', aboutOpen && 'rotate-180')} />
            </button>
            <div id={aboutId} hidden={!aboutOpen} className="mt-1 flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {problem.difficulty ? <Badge>{problem.difficulty[0].toUpperCase() + problem.difficulty.slice(1)}</Badge> : null}
                {concepts.map((concept) => (
                  <ConceptChip key={concept}>{concept}</ConceptChip>
                ))}
                {problem.minutes ? <span className="ml-1 text-small text-fg-3">About {problem.minutes} min</span> : null}
              </div>
              <SourceLine sources={problem.sources} />
            </div>
          </div>
        ) : null}
      </div>

      <ol className="mt-6">
        {problem.steps.map((step, index) => {
          const key = keys[index]
          const status = statuses[index]
          if (index > activeIndex) return null
          if (index < activeIndex) {
            return status === 'open' ? null : (
              <li key={key} className={sheet.step.row}>
                <div className={sheet.step.print}>
                  <div className="border-t border-border">
                    <DoneStep number={index + 1} status={status} answer={answerText(step)} />
                  </div>
                </div>
              </li>
            )
          }
          return (
            <li key={`${key}|${problem.title}`} aria-current="step" className={cn(index > 0 && 'pt-6')}>
              <ActiveStep
                step={step}
                feedback={feedback?.key === key ? feedback.kind : null}
                isLast={index === problem.steps.length - 1}
                label={problem.steps.length > 1 ? `Step ${index + 1} of ${problem.steps.length}` : undefined}
                labelRef={focus.register('now')}
                onCheck={(answer) => onCheck(step, key, answer)}
                onDontKnow={() => onDontKnow(key)}
                onTryAgain={() => setFeedback(null)}
                onMissHelp={(help) => setHelps((current) => (current[key] === help ? current : { ...current, [key]: help }))}
                attempted={progress.attempted.includes(key)}
                missed={progress.missRungs[key] !== undefined}
                rung={progress.rungs[key] ?? 0}
                onHint={(rung) => {
                  pin()
                  markHinted(key, rung)
                }}
                onHelp={(rung) => {
                  pin()
                  markHinted(key, rung)
                }}
                tutorConfig={{ topicId, problemId: problem.id, problemTitle: problem.title, stepIndex: index, stepKey: key }}
                onReveal={() => {
                  pin()
                  markRevealed(key)
                  setFeedback({ key, kind: 'revealed' })
                }}
                onNext={() => {
                  setFeedback(null)
                  focus.request('now')
                }}
              />
            </li>
          )
        })}
        {stepsAhead > 0 ? (
          <li className={sheet.step.row}>
            <p className={cn(sheet.step.print, 'mt-5 text-small text-fg-3')}>{stepsAhead === 1 ? '1 more step' : `${stepsAhead} more steps`}</p>
          </li>
        ) : null}
      </ol>

      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-16 group-data-[attempt]/topic:max-sm:pb-24')}>
          {complete ? (
            <ProblemComplete
              headingRef={focus.register('now')}
              topicId={topicId}
              courseId={courseId}
              problems={problems}
              problemIndex={problemIndex}
              problem={problem}
              solved={statuses.filter((status) => status === 'solved').length}
              helps={helps}
              last={lastProblemOf(progress, problem, problemIndex)}
              states={problemStates(progress, problems)}
              examplesState={examplesState}
              passageConceptIds={passageConceptIds}
              onStartOver={() => {
                clear(keys, problem.id)
                focus.request('problem')
              }}
              onGo={select}
              onChoose={() => {
                setChoose(true)
                focus.request('choose')
              }}
            />
          ) : null}
          {complete && keys.some((key) => progress.missRungs[key] !== undefined) ? (
            <TrippedUp
              key={problem.id}
              saved={progress.trippedUp[problem.id] ?? ''}
              onSave={(answer) => setTrippedUp(problem.id, answer)}
            />
          ) : null}
          {complete && courseId && allDone ? <NextToday courseId={courseId} quiet className="mt-10" /> : null}
          {/* The other problems and "More practice" come after the one being worked on: neither is offered in front of it. */}
          <div className="mt-10">
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 pb-2">
              <p className="text-small text-fg-2 tabular">
                {solvedTotal} of {allKeys.length} steps solved
              </p>
              <GenerateOptions kind="practice" mode="more" submitLabel="Generate" focusPlaceholder="e.g. weighted graphs" align="end">
                <Button size="sm" variant="ghost" className="-mr-2.5 pointer-coarse:min-h-11">
                  More practice
                </Button>
              </GenerateOptions>
            </div>
            {problems.length > 1 ? <ProblemList problems={problems} progress={progress} current={problemIndex} onSelect={select} /> : null}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The closing line of a problem (spec 18.6): what comes next follows how it went (`nextPracticeProblem`). After help, an I
 * don't know or a shown answer, a problem on the same idea (easier first), else an easier one; when none left is fit to
 * recommend, the list. When support is recommended first it is the primary action, if there is any: a worked example that
 * covers the idea, else its pages, else having an example written; its link carries the problem (or the quiz) to go on to. After a clean sweep, a harder one. A problem with nothing solved says that is
 * common, with a pointer to the pages.
 */
function ProblemComplete({
  headingRef,
  topicId,
  courseId,
  problems,
  problemIndex,
  problem,
  solved,
  helps,
  last,
  states,
  examplesState,
  passageConceptIds,
  onStartOver,
  onGo,
  onChoose,
}: {
  headingRef: React.Ref<HTMLHeadingElement>
  topicId: string
  courseId: string | null
  problems: PracticeProblem[]
  problemIndex: number
  problem: PracticeProblem
  solved: number
  helps: Record<string, HelpAfterMiss>
  last: ReturnType<typeof lastProblemOf>
  states: PracticeProblemState[]
  examplesState: ExamplesState
  passageConceptIds: string[]
  onStartOver: () => void
  onGo: (index: number) => void
  onChoose: () => void
}) {
  const next = nextPracticeProblem(states, last)
  const target = next.index !== null ? problems[next.index] : null
  const harder = target !== null && !next.supportFirst && last.allFirstTry && difficultyRank(target.difficulty) > difficultyRank(problem.difficulty)
  const easier = target !== null && difficultyRank(target.difficulty) < difficultyRank(problem.difficulty) && (last.anyRung3 || last.idk || last.surrendered)
  // The support is about the idea that went badly (the one the next problem shares), when one did.
  const focus = next.focusConceptId ?? problem.conceptIds[0] ?? problem.steps.flatMap((step) => step.conceptIds)[0] ?? null
  const base = `/courses/${courseId}/topics/${topicId}`
  // Nothing is left to practice: the topic goes on to its quiz. It is the one primary then, and "Start over" is the quiet choice beside it.
  // When support is recommended first, that is said and offered, and the quiz stays as the plain way on.
  const finishedAll = states.every((state) => state.finished)
  // Problems are left, but only harder ones or a third try at the same idea: the student chooses, nothing is promised.
  const chooses = next.index === null && !finishedAll
  const quizHref = courseId ? `${base}?view=quiz` : null
  const onward: Onward = finishedAll ? { view: 'quiz' } : { view: 'practice', problem: target }
  // A written example on the idea, else its pages when the reader shows any, else the page that writes examples when it can.
  const example = exampleOffer(examplesState, focus, !useAiStatus().blocked)
  const reread = focus !== null && passageConceptIds.includes(focus)
  const support = example === 'read'
    ? { query: 'view=examples&fade=full', label: 'See one worked through first', words: finishedAll ? 'A worked example first will help' : 'One worked through first will help' }
    : reread
      ? { query: 'view=read', label: 'Read that part again first', words: 'Reading that part again first will help' }
      : example === 'write'
        ? { query: 'view=examples&fade=full', label: 'Have an example written first', words: 'You can have a worked example written first' }
        : null
  const focusQuery = focus ? `&focus=${encodeURIComponent(focus)}` : ''
  const supportHref = next.supportFirst && support && courseId ? withOnward(`${base}?${support.query}${focusQuery}`, topicId, onward) : null
  return (
    <div data-focus-block="" data-testid="problem-complete" className="border-t border-border pt-7">
      <h3 ref={headingRef} className="text-title text-fg outline-none">Problem complete</h3>
      <p className="mt-1 max-w-measure text-body text-fg-2">
        You solved {solved} of {problem.steps.length} steps.
        {next.sameIdea ? (easier ? ' The next problem tries the same idea again, at an easier level.' : ' The next problem tries the same idea again.') : easier ? ' The next problem is an easier one.' : ''}
        {chooses ? ' The problems left are harder, or try the same idea at this level again.' : ''}
        {supportHref && support ? ` ${support.words}${finishedAll ? ', then the quiz.' : '.'}` : ''}
        {finishedAll && !supportHref ? ' That is all the practice for this topic.' : ''}
      </p>
      {solved === 0 ? <NoneSolved topicId={topicId} problem={problem} helps={helps} onward={onward} /> : null}
      <StepActions className="mt-6">
        {supportHref && support ? (
          <Button asChild size="lg" variant="primary">
            <a href={supportHref}>{support.label}</a>
          </Button>
        ) : null}
        {next.index !== null ? (
          <Button size="lg" variant={supportHref ? 'ghost' : 'primary'} onClick={() => onGo(next.index as number)}>
            {harder ? 'A harder one' : 'Next problem'}
          </Button>
        ) : null}
        {chooses ? (
          <Button size="lg" variant={supportHref ? 'ghost' : 'primary'} onClick={onChoose}>
            Choose a problem
          </Button>
        ) : null}
        {finishedAll && quizHref ? (
          <Button asChild size="lg" variant={supportHref ? 'ghost' : 'primary'}>
            <Link href={quizHref} scroll={false} data-testid="practice-to-quiz">
              Continue to Quiz
            </Link>
          </Button>
        ) : null}
        <Button size="lg" variant="ghost" onClick={onStartOver}>
          Start over
        </Button>
      </StepActions>
    </div>
  )
}

/** "None of these came easily": the expected-miss line with the page where the first missed concept is covered, and a link to it. */
function NoneSolved({ topicId, problem, helps, onward }: { topicId: string; problem: PracticeProblem; helps: Record<string, HelpAfterMiss>; onward: Onward }) {
  const [read, setRead] = React.useState<HelpAfterMiss | null>(null)
  const known = Object.values(helps).flatMap((help) => help.pointers)
  const stepIndex = problem.steps.findIndex((step) => step.conceptIds.length > 0)
  React.useEffect(() => {
    // After a reload no step holds what it said: the server still knows, so ask it for the first step with concepts.
    if (known.length > 0 || stepIndex < 0) return
    let live = true
    const query = new URLSearchParams({ ...problemName(problem), stepIndex: String(stepIndex) })
    void fetch(`/api/topics/${topicId}/practice-tutor?${query}`)
      .then((response) => (response.ok ? (response.json() as Promise<{ help?: HelpAfterMiss }>) : null))
      .then((body) => live && body?.help && setRead(body.help))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [known.length, stepIndex, topicId, problem])
  // One that opens at the passage before one that only names a page.
  const pointers = [...known, ...(read?.pointers ?? [])]
  const pointer = pointers.find((item) => item.chunkId) ?? pointers[0]
  return (
    <div className="mt-1 flex flex-col gap-1 text-small text-fg-2">
      <ExpectedMiss surface="practice_none_solved" page={pointer?.page ?? null} />
      {pointer ? (
        <a href={withOnward(pointer.href, topicId, onward)} className="self-start text-accent underline underline-offset-2 hover:text-accent-hover">
          Re-read {asTitle(pointer.conceptName)}
          {pointer.page !== null ? `, ${formatPages(pointer.page, null, pointer.unit)}` : ''}
        </a>
      ) : null}
    </div>
  )
}
