'use client'

import * as React from 'react'
import { CaretDown, CheckCircle, ListNumbers, Plus } from '@phosphor-icons/react/dist/ssr'
import { SourceLine } from '@/components/learning/source-link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Card } from '@/components/ui/card'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { MathText } from '@/components/ui/math-text'
import { statusLabel, useServerDraft } from '@/features/learning/use-server-draft'
import {
  exampleSig,
  itemHasWork,
  parseWorkedExampleDraft,
  savedItem,
  toWorkedExampleDraft,
  workedExampleKey,
  type WorkedExampleDraft,
  type WorkedExampleItem,
} from '@/lib/drafts/worked-example-draft'
import { fadeFor, hiddenSteps, hidesWhy, type FadeLevel } from '@/lib/learning/fade'
import { pluralize } from '@/lib/format'
import type { CheckGrade } from '@/lib/reader/checks'
import { cn } from '@/lib/utils'
import { CompletionRow } from './completion-row'
import { ConceptChip } from './concept-chip'
import { AttemptFirst, type FadedState } from './faded-step'
import { GenerateOptions } from './generation-ui'
import { useCheckGrader } from './use-check-grader'
import { useMarkComplete } from './use-mark-complete'
import type { ExamplesContent, SolvedExample, SolvedStep } from './types'

type FadedControls = {
  /** Steps (0-based) the student predicts before they show. */
  hidden: number[]
  /** Whether each step's "why" waits for the student's guess. */
  hideWhy: boolean
  level: FadeLevel
  /** What the student has done with each hidden part, by key (`step-2`, `why-0`). */
  done: Record<string, FadedState>
  /** The predictions typed so far, by key. */
  drafts: Record<string, string>
  onDraft: (key: string, text: string) => void
  onReveal: (key: string, idk: boolean) => void
  onGrade: (key: string, question: string, conceptIds: string[], grade: CheckGrade) => Promise<void>
}

function StepText({ step, index, example, fade }: { step: SolvedStep; index: number; example: SolvedExample; fade: FadedControls }) {
  const whyKey = `why-${index}`
  return (
    <>
      {step.description ? (
        <p className="text-body-strong text-fg">
          <span className="sr-only">Step {index + 1}: </span>
          <MathText>{step.description}</MathText>
        </p>
      ) : null}
      {step.work ? <LazyMarkdown variant="compact" className="mt-2">{step.work}</LazyMarkdown> : null}
      {step.explanation && fade.hideWhy ? (
        <div className="mt-3">
          <AttemptFirst
            title="Why this step? Write your guess"
            inputLabel="Your guess"
            placeholder="Write why you think this step is done"
            revealLabel="Show why"
            state={fade.done[whyKey]}
            text={fade.drafts[whyKey] ?? ''}
            onText={(text) => fade.onDraft(whyKey, text)}
            onReveal={(idk) => fade.onReveal(whyKey, idk)}
            onGrade={(grade) => fade.onGrade(whyKey, `Why does step ${index + 1} of the worked example "${example.title}" come next?`, step.conceptIds, grade)}
          >
            <LazyMarkdown variant="compact" className="text-small! text-fg-2!">
              {step.explanation}
            </LazyMarkdown>
          </AttemptFirst>
        </div>
      ) : step.explanation ? (
        <LazyMarkdown variant="compact" className="mt-2 text-small! text-fg-2!">
          {step.explanation}
        </LazyMarkdown>
      ) : null}
    </>
  )
}

function StepTimeline({ example, visible, fade }: { example: SolvedExample; visible: number; fade: FadedControls }) {
  // Steps stop at the first hidden one the student has not yet predicted: what comes after it waits for them.
  const stop = example.steps.findIndex((_, index) => fade.hidden.includes(index) && !fade.done[`step-${index}`])
  const shownCount = stop === -1 ? visible : Math.min(visible, stop + 1)
  return (
    <ol className="flex flex-col">
      {example.steps.slice(0, shownCount).map((step, index) => {
        const last = index === Math.min(shownCount, example.steps.length) - 1
        const key = `step-${index}`
        const predicting = fade.hidden.includes(index)
        return (
          <li key={`${step.number}-${index}`} className="relative flex gap-3 pb-5 last:pb-0">
            {last ? null : <span aria-hidden="true" className="absolute bottom-0 left-3 top-7 w-px bg-border" />}
            <span
              aria-hidden="true"
              className="relative z-[1] grid size-6 shrink-0 place-items-center rounded-full bg-surface-2 text-caption text-fg-2 tabular"
            >
              {index + 1}
            </span>
            <div className="min-w-0 flex-1 pt-px">
              {predicting ? (
                <AttemptFirst
                  title={fade.level === 'problem_first' ? `Step ${index + 1}: your next move` : 'Predict the next step'}
                  inputLabel="Your prediction"
                  placeholder="Write what you think comes next"
                  revealLabel="Show step"
                  state={fade.done[key]}
                  text={fade.drafts[key] ?? ''}
                  onText={(text) => fade.onDraft(key, text)}
                  onReveal={(idk) => fade.onReveal(key, idk)}
                  onGrade={(grade) => fade.onGrade(key, `What is step ${index + 1} of the worked example "${example.title}"? ${example.problem}`, step.conceptIds, grade)}
                >
                  <StepText step={step} index={index} example={example} fade={fade} />
                </AttemptFirst>
              ) : (
                <StepText step={step} index={index} example={example} fade={fade} />
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

const STEP_MODE_KEY = 'margins.examplesStepMode'
const stepModeListeners = new Set<() => void>()
const subscribeStepMode = (listener: () => void) => {
  stepModeListeners.add(listener)
  return () => void stepModeListeners.delete(listener)
}
/** "Try each step" (guess first) unless the student chose "See the steps" before; the server render and the first paint say the same. */
const readStepMode = () => {
  try {
    return window.localStorage.getItem(STEP_MODE_KEY) !== 'all'
  } catch {
    return true
  }
}

/** Whether the examples open one step at a time, with the choice kept in this browser. Guess-first is the default (effort before help). */
function useStepMode(): [boolean, (on: boolean) => void] {
  const stepMode = React.useSyncExternalStore(subscribeStepMode, readStepMode, () => true)
  const set = React.useCallback((on: boolean) => {
    try {
      window.localStorage.setItem(STEP_MODE_KEY, on ? 'step' : 'all')
    } catch {
      // Private mode: the choice lasts until the page is left.
    }
    stepModeListeners.forEach((listener) => listener())
  }, [])
  return [stepMode, set]
}

/** What the example asks of the student, in a few words (draft copy, spec 18.6): how much of it is worked for them. */
function levelCaption(level: FadeLevel, hidden: number): string {
  if (level === 'full') return 'Steps shown, guess each reason first'
  if (level === 'problem_first') return 'Your turn first'
  return hidden === 1 ? 'One step left for you' : `${hidden} steps left for you`
}

/** The self-grades of the hidden parts the student has opened so far: an "I don't know" counts as Missed (spec 18.6). */
function gradesOf(done: Record<string, FadedState>): CheckGrade[] {
  return Object.values(done).flatMap((state) => (state.idk ? ['missed' as const] : state.grade ? [state.grade] : []))
}

function ExampleCard({
  topicId,
  example,
  index,
  open,
  onToggle,
  stepMode,
  shown,
  onShowNext,
  level,
  focusConceptId,
  onGrades,
  onEngage,
  onGrade,
  saved,
  onWork,
}: {
  topicId: string
  example: SolvedExample
  index: number
  open: boolean
  onToggle: () => void
  stepMode: boolean
  shown: number
  onShowNext: () => void
  /** This example's level: from the start level and the grades of the examples before it, fixed once the student has begun this one. */
  level: FadeLevel
  /** The concept the next activity opened the examples for: a full example viewed with it is instruction. */
  focusConceptId?: string | null
  /** The grades given on this example so far, for the levels of the examples after it. */
  onGrades: (index: number, grades: CheckGrade[]) => void
  /** The student began this example: its level stays as it is, whatever they grade on the others. */
  onEngage: (index: number, level: FadeLevel) => void
  onGrade: (input: { question: string; grade: CheckGrade; idk: boolean; conceptIds: string[] }) => Promise<boolean>
  /** What the student had done here before the page was loaded again (spec 18.7). */
  saved?: WorkedExampleItem
  /** The predictions and the opened or graded parts changed: keep them. */
  onWork: (index: number, work: { drafts: Record<string, string>; done: Record<string, FadedState> }) => void
}) {
  const panelId = React.useId()
  const [done, setDone] = React.useState<Record<string, FadedState>>(saved?.done ?? {})
  const [drafts, setDrafts] = React.useState<Record<string, string>>(saved?.drafts ?? {})
  // Told after the first render only: opening the page with saved work is not a change to keep.
  const reported = React.useRef(false)
  React.useEffect(() => {
    if (!reported.current) {
      reported.current = true
      return
    }
    onWork(index, { drafts, done })
  }, [index, drafts, done, onWork])
  const grades = gradesOf(done)
  const gradeList = grades.join(',')
  const begun = Object.keys(done).length > 0 || Object.values(drafts).some((text) => text.trim() !== '')
  React.useEffect(() => {
    onGrades(index, gradeList ? (gradeList.split(',') as CheckGrade[]) : [])
  }, [gradeList, index, onGrades])
  React.useEffect(() => {
    if (begun) onEngage(index, level)
  }, [begun, index, level, onEngage])
  // A full example the student is looking at, on a concept the next activity sent them to, is the idea shown to them (spec 18.5):
  // an instruction event, once a day. Without it the examples would be offered again for the same gap.
  const posted = React.useRef(false)
  React.useEffect(() => {
    if (!open || level !== 'full' || !focusConceptId || posted.current) return
    posted.current = true
    void fetch(`/api/topics/${topicId}/instruction`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'worked_example', conceptIds: [focusConceptId], ref: `${focusConceptId}:examples:${index}` }),
    }).catch(() => undefined)
  }, [open, level, focusConceptId, topicId, index])
  const fade: FadedControls = {
    hidden: hiddenSteps(level, index, example.steps.length),
    hideWhy: hidesWhy(level, index),
    level,
    done,
    drafts,
    onDraft: (key, text) => setDrafts((current) => ({ ...current, [key]: text })),
    onReveal: (key, idk) => setDone((current) => ({ ...current, [key]: { idk, grade: null, recorded: true } })),
    onGrade: async (key, question, conceptIds, grade) => {
      const recorded = await onGrade({ question, grade, idk: done[key]?.idk ?? false, conceptIds })
      setDone((current) => ({ ...current, [key]: { idk: current[key]?.idk ?? false, grade, recorded } }))
    },
  }
  const visible = stepMode ? Math.min(example.steps.length, Math.max(1, shown)) : example.steps.length
  const pending = fade.hidden.some((step) => step < visible && !done[`step-${step}`])
  // A "why" the student was asked to guess and has not (written or "I don't know") is a prediction still owed: the answer waits for it,
  // as it does for a hidden step, so the closing line is never read before the guess is made.
  const whyOwed = fade.hideWhy && example.steps.some((step, step_index) => !!step.explanation && !done[`why-${step_index}`])
  const stepsOwed = fade.hidden.some((step) => !done[`step-${step}`])
  const allShown = visible >= example.steps.length && !stepsOwed && !whyOwed

  return (
    <Card className="p-0">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className="flex w-full items-center gap-3 rounded-card px-5 py-4 text-left"
        >
          <span className="tabular text-body-strong text-fg-3">{index + 1}</span>
          <span className="min-w-0 flex-1 text-subheading text-fg">
            <MathText>{example.title}</MathText>
          </span>
          {example.difficulty ? (
            <Badge tone={example.difficulty === 'hard' ? 'warning' : 'neutral'}>
              {example.difficulty[0].toUpperCase() + example.difficulty.slice(1)}
            </Badge>
          ) : null}
          <CaretDown
            aria-hidden="true"
            className={cn('size-4 shrink-0 text-fg-3 transition-transform duration-180', open && 'rotate-180')}
          />
        </button>
      </h2>
      {open ? (
        <div id={panelId} className="flex flex-col gap-6 border-t border-border px-5 pb-5 pt-5">
          {example.problem ? (
            <LazyMarkdown variant="question">{example.problem}</LazyMarkdown>
          ) : null}

          {example.steps.length > 0 ? (
            <section aria-label={`Solution: ${example.title}`}>
              <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h3 className="text-subheading text-fg">Solution</h3>
                <span className="text-caption text-fg-3">{levelCaption(level, fade.hidden.length)}</span>
              </div>
              {level === 'problem_first' ? (
                <p className="mb-3 text-small text-fg-2">Try it first. Write your next move, then the step opens.</p>
              ) : fade.hidden.length > 0 ? (
                <p className="mb-3 text-small text-fg-2">Write a guess for the hidden step, then check it.</p>
              ) : fade.hideWhy ? (
                <p className="mb-3 text-small text-fg-2">The steps are shown. Write a guess for why before each explanation opens.</p>
              ) : null}
              <StepTimeline example={example} visible={visible} fade={fade} />
              {stepMode && visible < example.steps.length && !pending ? (
                <Button className="mt-4" size="sm" variant="secondary" onClick={onShowNext}>
                  Show next step
                </Button>
              ) : null}
            </section>
          ) : null}

          {example.finalAnswer && !allShown && (stepsOwed || whyOwed) ? (
            <p className="text-small text-fg-3">The answer opens once you have written your guesses.</p>
          ) : null}

          {example.finalAnswer && allShown ? (
            <section aria-label={`Answer: ${example.title}`} className="rounded-card bg-accent-soft p-4 text-accent-soft-fg">
              <h3 className="mb-1.5 flex items-center gap-2 text-subheading">
                <CheckCircle aria-hidden="true" weight="fill" className="size-4" />
                Answer
              </h3>
              <LazyMarkdown variant="compact" className="text-accent-soft-fg!">
                {example.finalAnswer}
              </LazyMarkdown>
            </section>
          ) : null}

          {example.keyConcepts.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-small text-fg-2">Key ideas</span>
              {example.keyConcepts.map((concept) => (
                <ConceptChip key={concept}>{concept}</ConceptChip>
              ))}
            </div>
          ) : null}

          <SourceLine sources={example.sources} />
        </div>
      ) : null}
    </Card>
  )
}

type ExamplesViewProps = {
  topicId: string
  /** The course, which the unsent predictions are kept under. */
  courseId: string
  examples: ExamplesContent
  completed: boolean
  nextHref: string
  /** The first example's level (spec §5.5, §18.6): from the topic band, or `?fade=` when the next activity asks for full support. */
  level: FadeLevel
  /** `?focus=<conceptId>`: the concept the next activity opened the examples for. Used for instruction events in phase 2. */
  focusConceptId?: string | null
}

type ExamplesBodyProps = Omit<ExamplesViewProps, 'courseId'> & {
  /** The work saved from before the page was loaded again, or null. */
  saved: WorkedExampleDraft | null
  onWork: (index: number, work: { drafts: Record<string, string>; done: Record<string, FadedState> }) => void
  onLevel: (index: number, level: FadeLevel) => void
}

/**
 * Worked examples as disclosure cards, with an optional step-by-step reveal. What the student predicts and does with each
 * hidden part is kept on the server (spec 18.7), so a reload, a closed tab or another device brings it back.
 */
export function ExamplesView({ courseId, ...props }: ExamplesViewProps) {
  const { topicId, examples } = props
  const draft = useServerDraft<WorkedExampleDraft>('worked_example', workedExampleKey(topicId), { projectId: courseId, topicId, parse: parseWorkedExampleDraft })
  // The work of each example, as the cards report it. The cards start empty and are shown again from the saved work once it has loaded.
  const latest = React.useRef<Record<number, WorkedExampleItem>>({})
  const titlesRef = React.useRef(examples.items.map((example) => example.title))
  React.useEffect(() => {
    titlesRef.current = examples.items.map((example) => example.title)
  })
  const [restored, setRestored] = React.useState<{ generation: number; draft: WorkedExampleDraft | null }>({ generation: 0, draft: null })
  const settled = React.useRef(false)
  React.useEffect(() => {
    if (settled.current || draft.status === 'loading') return
    settled.current = true
    // A student who began before the saved work arrived keeps what they have.
    if (!draft.value || Object.values(latest.current).some(itemHasWork)) return
    const kept = Object.fromEntries(
      titlesRef.current.flatMap((title, index) => {
        const item = savedItem(draft.value, index, title)
        return item ? [[index, item] as const] : []
      })
    )
    if (Object.keys(kept).length === 0) return
    latest.current = kept
    setRestored((current) => ({ generation: current.generation + 1, draft: draft.value }))
  }, [draft.status, draft.value])

  const { set, clear } = draft
  const keep = React.useCallback(
    (index: number, patch: Partial<WorkedExampleItem>) => {
      const title = titlesRef.current[index]
      if (title === undefined) return
      const current = latest.current[index] ?? { sig: exampleSig(title), drafts: {}, done: {} }
      latest.current = { ...latest.current, [index]: { ...current, ...patch } }
      const next = toWorkedExampleDraft(latest.current)
      if (next) set(next)
      else void clear()
    },
    [set, clear]
  )
  const onWork = React.useCallback(
    (index: number, work: { drafts: Record<string, string>; done: Record<string, FadedState> }) => keep(index, work),
    [keep]
  )
  const onLevel = React.useCallback(
    (index: number, level: FadeLevel) => {
      if (latest.current[index]?.level !== level) keep(index, { level })
    },
    [keep]
  )
  const status = statusLabel(draft.status)

  return (
    <>
      <ExamplesBody key={restored.generation} {...props} saved={restored.draft} onWork={onWork} onLevel={onLevel} />
      {status && draft.value ? (
        <p role="status" className="mt-3 max-w-[720px] text-caption text-fg-3" data-testid="examples-draft-status">
          {status}
        </p>
      ) : null}
    </>
  )
}

function ExamplesBody({ topicId, examples, completed, nextHref, level, focusConceptId, saved, onWork, onLevel }: ExamplesBodyProps) {
  const items = examples.items
  // A link about one concept (`?focus=`) opens the first example that works with it, and only that example records the idea as
  // shown. With none on it, the first example stands in, as before.
  const covering = focusConceptId
    ? items.findIndex((example) => example.conceptIds.includes(focusConceptId) || example.steps.some((step) => step.conceptIds.includes(focusConceptId)))
    : -1
  const focusIndex = covering >= 0 ? covering : 0
  const [openIds, setOpenIds] = React.useState<number[]>([focusIndex])
  const focusRef = React.useRef<HTMLDivElement>(null)
  const arrivedAt = React.useRef(focusIndex)
  React.useEffect(() => {
    // Only on arrival: the student's own scrolling afterwards is theirs.
    if (arrivedAt.current === 0) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    focusRef.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
  }, [])
  const [stepMode, setStepMode] = useStepMode()
  const [shown, setShown] = React.useState<Record<number, number>>({})
  // Each example's level follows the self-grades given so far (spec 18.6): one Missed or "I don't know" on the example before
  // moves it towards more support, all Got it on each of the two before moves it towards less. It is recomputed as the student
  // grades, and fixed for an example once they have begun it.
  const [gradesBy, setGradesBy] = React.useState<Record<number, CheckGrade[]>>({})
  const [fixed, setFixed] = React.useState<Record<number, FadeLevel>>(() =>
    Object.fromEntries(items.flatMap((example, index) => {
      const at = savedItem(saved, index, example.title)?.level
      return at ? [[index, at] as const] : []
    }))
  )
  const setGrades = React.useCallback(
    (index: number, grades: CheckGrade[]) =>
      setGradesBy((current) => (current[index]?.join(',') === grades.join(',') || (!current[index] && grades.length === 0) ? current : { ...current, [index]: grades })),
    []
  )
  const fix = React.useCallback((index: number, at: FadeLevel) => setFixed((current) => (current[index] ? current : { ...current, [index]: at })), [])
  const engage = React.useCallback(
    (index: number, at: FadeLevel) => {
      fix(index, at)
      onLevel(index, at)
    },
    [fix, onLevel]
  )
  const levelOf = (index: number): FadeLevel => fixed[index] ?? fadeFor(level, Array.from({ length: index }, (_, earlier) => gradesBy[earlier] ?? []))
  const { completed: isCompleted, saving, mark } = useMarkComplete(topicId, 'examplesCompleted', completed)
  const gradeCheck = useCheckGrader(topicId)

  const toggle = (index: number) =>
    setOpenIds((current) => (current.includes(index) ? current.filter((item) => item !== index) : [...current, index]))

  return (
    <div className="max-w-[720px]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-small text-fg-2">{pluralize(items.length, 'example')}</p>
        <GenerateOptions
          kind="examples"
          mode="more"
          submitLabel="Generate"
          focusPlaceholder="e.g. problems with cycles"
          align="end"
        >
          <Button size="sm" variant="secondary" icon={<Plus />}>
            More examples
          </Button>
        </GenerateOptions>
      </div>
      {/* How the steps show is a choice between two views, not an action: a quiet segmented control with one line on the chosen one.
          The first visit is "Try each step" (guess before a step opens); the choice is remembered in this browser afterwards. */}
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <SegmentedControl
          aria-label="How to work an example"
          value={stepMode ? 'step' : 'all'}
          onValueChange={(value) => setStepMode(value === 'step')}
          options={[
            { value: 'step', label: 'Try each step' },
            { value: 'all', label: 'See the steps' },
          ]}
        />
        <p className="min-w-0 flex-1 basis-56 text-small text-fg-2" data-testid="examples-mode-note">
          {stepMode ? 'Guess each step before it opens.' : 'Every step is shown at once.'}
        </p>
      </div>

      <div className="flex flex-col gap-3">
        {items.map((example, index) => (
          <div key={`${index}-${example.title}`} ref={index === focusIndex ? focusRef : undefined} className="scroll-mt-24">
            <ExampleCard
              topicId={topicId}
              example={example}
              index={index}
              open={openIds.includes(index)}
              onToggle={() => toggle(index)}
              stepMode={stepMode}
              shown={shown[index] ?? 1}
              onShowNext={() => setShown((current) => ({ ...current, [index]: (current[index] ?? 1) + 1 }))}
              level={levelOf(index)}
              focusConceptId={index === focusIndex ? focusConceptId : null}
              onGrades={setGrades}
              onEngage={engage}
              saved={savedItem(saved, index, example.title)}
              onWork={onWork}
              onGrade={async (input) => (await gradeCheck({ ...input, conceptId: null }))?.recorded === true}
            />
          </div>
        ))}
      </div>

      <CompletionRow
        completed={isCompleted}
        saving={saving}
        markLabel="Mark as done"
        doneText="You've worked through these examples."
        nextHref={nextHref}
        nextLabel="Next: Practice"
        onMark={mark}
      />
    </div>
  )
}
