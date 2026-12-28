'use client'

import { asTitle } from '@/lib/format'
import { formatPages } from '@/lib/topics/sources'
import * as React from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { CaretDown, Microphone, MicrophoneSlash, Question } from '@phosphor-icons/react/dist/ssr'
import { Note } from '@/components/learning/note'
import { Button } from '@/components/ui/button'
import { LazyMarkdownInline } from '@/components/ui/lazy-markdown'
import { MathText } from '@/components/ui/math-text'
import { quoteOnOneLine } from '@/lib/chat/citations'
import { IconButton } from '@/components/ui/icon-button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { sheet } from '@/components/ui/margin-sheet'
import { Textarea } from '@/components/ui/textarea'
import { apiFetch, isApiError } from '@/lib/api/client'
import { markAnswer } from '@/lib/learning/answer-marks'
import { groupByConcept, MAX_RECALL_ANSWER_CHARS, type RecallCard, type RecallFeedback, type RecallState, type RevealedClaim } from '@/lib/learning/recall-shared'
import { defaultLanguageCode, getRecognitionConstructor, languageTag, newFinalWords, resultsFromEvent, type RecognitionLike } from '@/features/voice/speech'
import type { ActivityKind } from '@/lib/learning/next-activity'
import { cn } from '@/lib/utils'
import { activityLabel, opensExplainer, opensHere } from './activity-copy'
import { clearDraft, draftKey, openDraft, parseDraft, parseRecallPayload, type RecallDraftPayload } from './recall-draft'
import { StepActions } from './step-actions'
import { useActivityInProgress, useAttemptFocus, useOptionalTopic } from './topic-provider'
import { NextToday } from '@/features/learning/next-today'
import { ExpectedMiss } from '@/features/learning/expected-miss'
import { statusLabel, useServerDraft } from '@/features/learning/use-server-draft'
import type { HelpAfterMiss } from '@/lib/learning/instruction-server'
import { AiBlockedNote, useAiStatus } from '@/features/ai/ai-status'
import { focusElement, studentStays, useFocusRequest } from '@/lib/hooks/use-focus'
import { subscribeNever } from '@/lib/utils/subscribe-never'

type Props = {
  topicId: string
  state: RecallState
  /** Where the step goes on to once the student is done (or skips it). */
  nextHref: string
  nextLabel: string
  /** What to do next on the topic (it changes once an answer is graded: the page is read again). */
  next: { kind: ActivityKind; href: string }
  /** A teach-back can be done out loud: the voice lobby with Teach it back chosen for this idea. */
  voiceHref?: string
}

/** A check that has been asked for: on its way, or back without a grade (an error, or a question about the answer). */
type Check = 'checking' | 'open'

type Submitted =
  | { status: 'graded'; feedback: RecallFeedback }
  | { status: 'ungraded'; clarifyingQuestion: string }

/**
 * Answers on their way to the grader, by topic and card. They outlive the card that sent them: a student who leaves and is back
 * before the reply finds Check still busy, so the same answer is not sent twice. `text` is what was in the box when it was sent;
 * `follower` is the card that shows the reply (the last one to wait for it).
 */
type PendingCheck = { text: string; idk: boolean; reply: Promise<Submitted>; follower: object | null; stays: () => boolean }
const pendingChecks = new Map<string, PendingCheck>()
const checkKey = (topicId: string, cardKey: string) => `${topicId}:${cardKey}`

/** How long an answer may take to be graded. The server gives the grader 60 seconds, so its own error comes first. */
const CHECK_TIMEOUT_MS = 90_000

/** The browser can turn speech into text (Chrome, Edge, Safari): dictation is offered only then. */
const useCanDictate = () => React.useSyncExternalStore(subscribeNever, () => getRecognitionConstructor() !== null, () => false)

/** The card's older, sessionStorage-only draft (text, and the reading-was-opened mark): read when the page shows, never during the server render. */
function useStoredDraft(topicId: string, cardKey: string) {
  const raw = React.useSyncExternalStore(
    subscribeNever,
    () => {
      try {
        return window.sessionStorage.getItem(draftKey(topicId, cardKey))
      } catch {
        return null
      }
    },
    () => null
  )
  return React.useMemo(() => parseDraft(raw), [raw])
}

const storage = (): Storage | null => {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

const gapsIn = (feedback: RecallFeedback) => feedback.idk || feedback.wrong.length > 0 || feedback.missed.length > 0

const QUIET_LINK = 'inline-flex min-h-8 items-center rounded-chip text-small text-fg-2 underline decoration-border-strong underline-offset-[3px] hover:text-fg pointer-coarse:min-h-11'

/**
 * The Recall step (spec §5.3): close the book and write what you remember, a card per objective and one for the
 * whole topic, or a teach-back of one idea. One question is on screen at a time and the others are a row each. The
 * reading is not on this page. An answer is graded against the claims of the student's own pages: their words stay on
 * the left with marks on them, and the margin says what was covered, what is not right (with the page's words) and what
 * was missed, as a question. "Show me what I missed" is a separate choice.
 */
export function RecallView({ topicId, state, nextHref, nextLabel, next, voiceHref }: Props) {
  const teachBack = state.mode === 'teach_back'
  const courseId = useOptionalTopic()?.courseId ?? null
  const pathname = usePathname()
  const search = useSearchParams()
  const [feedbacks, setFeedbacks] = React.useState(() => new Map(state.cards.flatMap((card) => (card.latest ? [[card.key, card.latest] as const] : []))))
  // A card whose answer is being checked, or whose check did not finish, stays mounted behind the one on screen: its result, its
  // error and its busy button are still there when the student comes back to it.
  // The answers still on their way when this page was opened: each card follows its own, even if the reply lands while the page is drawn.
  const [found] = React.useState(
    () => new Map(state.cards.flatMap((card) => {
      const check = pendingChecks.get(checkKey(topicId, card.key))
      return check ? [[card.key, check] as const] : []
    }))
  )
  const [held, setHeld] = React.useState<ReadonlyMap<string, Check>>(() => new Map([...found.keys()].map((key) => [key, 'checking'] as const)))
  const hold = (key: string, check: Check | null) =>
    setHeld((current) => {
      const next = new Map(current)
      if (check) next.set(key, check)
      else next.delete(key)
      return next
    })
  const total = state.cards.length
  // The first graded answer counts as "recalled" for the topic (the learning model needs one), but the step is only
  // finished when every prompt has an answer.
  const graded = feedbacks.size > 0
  const complete = feedbacks.size >= total
  const unanswered = state.cards.filter((card) => !feedbacks.has(card.key))
  // It opens on the first question without an answer; a finished step opens on the first one with something to look at.
  const [currentKey, setCurrentKey] = React.useState(() => {
    const needsLook = state.cards.find((card) => card.latest && gapsIn(card.latest))
    return (state.cards.find((card) => card.latest === null) ?? needsLook ?? state.cards[0]).key
  })
  const at = Math.max(0, state.cards.findIndex((card) => card.key === currentKey))
  const card = state.cards[at]
  const others = state.cards.filter((other) => other.key !== card.key)
  const waiting = unanswered.filter((other) => other.key !== card.key && held.get(other.key) !== 'checking')
  const following = waiting.find((other) => state.cards.indexOf(other) > at) ?? waiting[0] ?? unanswered.find((other) => other.key !== card.key) ?? null
  const open = (key: string) => {
    setCurrentKey(key)
    requestAnimationFrame(() => {
      focusElement(document.querySelector<HTMLElement>(`textarea[aria-labelledby="recall-${key}"]`) ?? document.getElementById(`recall-${key}`))
    })
  }
  // This view ends in its own next step, so the topic's next-activity line does not repeat it above.
  useActivityInProgress(true)
  // Once everything is answered the way on is the topic's next activity, as the main button. The explanation of the student's
  // gaps is a detour on the way to the next step: it is the main button then, and the next step stays beside it.
  const detour = complete && opensExplainer(next) && !opensHere(next.href, pathname, search)
  const onward = complete && !opensHere(next.href, pathname, search) ? { href: next.href, label: activityLabel(next) } : { href: nextHref, label: nextLabel }
  const wayOn = following ? (
    <Button size="lg" variant="primary" onClick={() => open(following.key)}>
      Next idea
    </Button>
  ) : (
    <Button asChild size="lg" variant="primary">
      <Link href={onward.href} scroll={false}>
        {onward.label}
      </Link>
    </Button>
  )
  const after = (
    <>
      {others.length > 0 ? (
        <section aria-label="The other ideas">
          <ul className="border-t border-border">
            {others.map((other) => {
              const feedback = feedbacks.get(other.key)
              const check = held.get(other.key)
              const graded = feedback ? (gapsIn(feedback) ? 'Look again' : 'Covered') : 'Not answered yet'
              const status = check === 'checking' ? 'Checking…' : check === 'open' ? 'Not checked yet' : graded
              return (
                <li key={other.key} className="border-b border-border">
                  <button type="button" onClick={() => open(other.key)} className="group flex min-h-12 w-full items-center justify-between gap-6 rounded-chip py-2.5 text-left text-body text-fg">
                    <MathText className="min-w-0 decoration-border-strong underline-offset-[3px] group-hover:underline">{other.prompt}</MathText>
                    <span className="shrink-0 text-small text-fg-3">{status}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
      <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-1 empty:hidden">
        {complete ? null : (
          <Link href={nextHref} scroll={false} className={QUIET_LINK}>
            {graded || teachBack ? nextLabel : 'Skip recall for now'}
          </Link>
        )}
        {detour ? (
          <Link href={nextHref} scroll={false} data-testid="recall-skip-explainer" className={QUIET_LINK}>
            {teachBack ? nextLabel : 'Continue to Practice'}
          </Link>
        ) : null}
        {voiceHref ? (
          <Link href={voiceHref} data-testid="do-it-out-loud" className={QUIET_LINK}>
            Do it out loud
          </Link>
        ) : null}
      </div>
      {complete && courseId ? <NextToday courseId={courseId} quiet className="mt-10" /> : null}
    </>
  )
  return (
    <div data-sheet="" className={cn(sheet.step.root, 'max-lg:pb-16 lg:min-h-[calc(var(--page-fill)-42px)] group-data-[attempt]/topic:max-sm:pb-24')}>
      {state.cards.map((shown, index) => {
        const current = shown.key === card.key
        return current || held.has(shown.key) ? (
          <Card
            key={shown.key}
            layout="sheet"
            hidden={!current}
            topicId={topicId}
            card={{ ...shown, latest: feedbacks.get(shown.key) ?? shown.latest }}
            label={total > 1 ? `Idea ${index + 1} of ${total}, book closed` : teachBack ? 'In your own words, book closed' : 'Book closed'}
            attempt={complete ? undefined : { status: total > 1 ? `Recall, ${index + 1} of ${total}` : 'Recall' }}
            onFeedback={(feedback) => setFeedbacks((existing) => new Map(existing).set(shown.key, feedback))}
            onCheck={(check) => hold(shown.key, check)}
            found={held.get(shown.key) === 'checking' ? found.get(shown.key) : undefined}
            wayOn={wayOn}
          >
            {current ? after : null}
          </Card>
        ) : null
      })}
    </div>
  )
}

/** What the reading being closed means for the score: behind one button, so the question stays the thing on the page. */
function Scoring() {
  const [open, setOpen] = React.useState(false)
  const id = React.useId()
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((current) => !current)}
        className="mt-1.5 inline-flex min-h-8 items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11"
      >
        How this is scored
        <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', open && 'rotate-180')} />
      </button>
      <p id={id} hidden={!open} className="mt-1 text-small text-fg-2">
        The reading stays closed while you answer. If you open it, the answer won&apos;t count toward your score. Seeing what you missed, or trying again the same day, counts as help, not as a fresh recall.
      </p>
    </>
  )
}

export function Card({
  topicId,
  projectId: course,
  card,
  layout = 'stack',
  hidden = false,
  label,
  attempt,
  onFeedback,
  onCheck,
  found,
  wayOn,
  children,
}: {
  topicId: string
  /** The course, outside the topic page (the map's teach-back); on it, the topic's own. */
  projectId?: string | null
  card: RecallCard
  /** `sheet` is the study step: the question and the answer on the left, what Margins says in the margin. `stack` is one column (the map's panel). */
  layout?: 'sheet' | 'stack'
  /** Another idea is on screen: this one only waits for its check. */
  hidden?: boolean
  /** The small line over the question. */
  label?: string
  /** The phone's focus view stays up between this question and the next. Without it, it is only up while the text box is open. */
  attempt?: { status: string }
  /** The feedback on this card, whenever it changes. */
  onFeedback?: (feedback: RecallFeedback) => void
  /** An answer went to be checked, came back without a grade, or (null) was graded. */
  onCheck?: (check: Check | null) => void
  /** A check that was on its way when the page around this card was opened. A card on its own looks for it itself. */
  found?: PendingCheck
  /** The main button once the answer is checked. */
  wayOn?: React.ReactNode
  /** What comes after the question: the other questions, and the way past them. */
  children?: React.ReactNode
}) {
  const router = useRouter()
  const headingId = `recall-${card.key}`
  const stored = useStoredDraft(topicId, card.key)
  const topicCourse = useOptionalTopic()?.courseId ?? null
  const projectId = course ?? topicCourse
  // What is being written lives on the server (spec 18.7): it survives a closed tab and another device. A draft key is two parts
  // with a colon between, and a teach-back's card key (tb:conceptId) has a colon of its own, which the server refused.
  const draft = useServerDraft<RecallDraftPayload>('recall', `${topicId}:${card.key.replace(':', '-')}`, { projectId, topicId, parse: parseRecallPayload })
  const canDictate = useCanDictate()
  const [feedback, setFeedback] = React.useState<RecallFeedback | null>(card.latest)
  const changeFeedback = (value: RecallFeedback) => {
    setFeedback(value)
    onFeedback?.(value)
  }
  // Which of the two answers is being graded: the other button waits, and the one pressed says what is happening.
  const [adopted] = React.useState(() => found ?? pendingChecks.get(checkKey(topicId, card.key)) ?? null)
  const [pending, setPending] = React.useState<'check' | 'idk' | null>(adopted && (adopted.idk ? 'idk' : 'check'))
  const busy = pending !== null
  const [answering, setAnswering] = React.useState(card.latest === null || busy)
  // A prompt being answered is an attempt: on a phone the topic's header and path give way to a small bar with Exit.
  // Exit leaves for the topics list, not the reading (opening the reading while an answer is open would void it); what was typed is a server draft, so it is still there on return.
  useAttemptFocus(!hidden && (answering || !!attempt), { status: attempt?.status })
  // What the student has typed since the page showed; until then the text is the stored draft.
  const [typed, setTyped] = React.useState<string | null>(null)
  const [voice, setVoice] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [clarify, setClarify] = React.useState<string | null>(null)
  const [listening, setListening] = React.useState(false)
  const recognizer = React.useRef<RecognitionLike | null>(null)
  const focus = useFocusRequest()
  const hiddenRef = React.useRef(hidden)
  React.useEffect(() => {
    hiddenRef.current = hidden
  })
  const { blocked, report } = useAiStatus()

  // The student's own typing, else the saved draft, else an older draft from this tab.
  const text = typed ?? draft.value?.text ?? stored.text
  const textRef = React.useRef(text)
  React.useEffect(() => {
    textRef.current = text
  })
  const abandoned = stored.abandoned
  const draftVoice = draft.value?.voice ?? stored.voice

  // The card is open while its text box is shown: opening the reading from here on abandons it.
  React.useEffect(() => {
    const store = storage()
    if (answering && store) openDraft(store, topicId, card.key)
  }, [answering, topicId, card.key])

  const stopListening = React.useCallback(() => {
    recognizer.current?.stop()
    recognizer.current = null
    setListening(false)
  }, [])
  React.useEffect(() => stopListening, [stopListening])
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (hidden) stopListening()
  }, [hidden, stopListening])

  function change(value: string, dictated = false) {
    const next = value.slice(0, MAX_RECALL_ANSWER_CHARS)
    textRef.current = next
    setTyped(next)
    const spoken = dictated || voice || draftVoice
    if (next) draft.set({ text: next, voice: spoken })
    else void draft.clear()
    if (dictated) setVoice(true)
  }

  function toggleDictation() {
    if (listening) return stopListening()
    const Recognition = getRecognitionConstructor()
    if (!Recognition) return
    const recognition = new Recognition()
    recognition.continuous = true
    recognition.interimResults = false
    recognition.lang = languageTag(defaultLanguageCode(navigator.language))
    // What is said follows what is in the box at that moment, so words typed while talking are kept, not written over.
    let taken = 0
    recognition.onresult = (event) => {
      const fresh = newFinalWords(resultsFromEvent(event), taken)
      taken = fresh.taken
      if (fresh.words.length > 0) change([textRef.current.trim(), ...fresh.words].filter(Boolean).join(' '), true)
    }
    recognition.onerror = () => stopListening()
    recognition.onend = () => setListening(false)
    recognizer.current = recognition
    setListening(true)
    recognition.start()
  }

  /** Waits for a check's reply and shows it: the card that sent it does, or the one that finds it still on its way. */
  async function follow(check: PendingCheck) {
    const me = {}
    check.follower = me
    try {
      const body = await check.reply
      if (check.follower !== me) return
      if (body.status === 'ungraded') {
        // The text stays: the student adds to it.
        setClarify(body.clarifyingQuestion)
        onCheck?.('open')
        return
      }
      const store = storage()
      if (store) clearDraft(store, topicId, card.key)
      // Only what was sent is done with: words written since then stay a draft, for another answer.
      if (!textRef.current || textRef.current === check.text) {
        await draft.clear({ keepNewer: true })
        setTyped(null)
        setVoice(false)
      }
      changeFeedback(body.feedback)
      setAnswering(false)
      // The text box is gone: the student lands on the feedback.
      if (!hiddenRef.current) focus.request('feedback', check.stays)
      onCheck?.(null)
      // The path ticks Recall and the next card moves on.
      React.startTransition(() => router.refresh())
    } catch (caught) {
      if (check.follower !== me) return
      // The draft is saved already: the text is still in the box for another try.
      onCheck?.('open')
      if (isApiError(caught)) report(caught.code)
      setError(isApiError(caught) ? caught.message : 'Your answer could not be graded. Try again.')
    } finally {
      if (check.follower === me) setPending(null)
    }
  }
  const followRef = React.useRef(follow)
  React.useEffect(() => {
    if (adopted) void followRef.current(adopted)
  }, [adopted])

  /** Sends the answer, or "I don't remember" (spec 18.3): no text, and nothing for the grader to read. */
  function send(idk: boolean) {
    const answer = idk ? '' : text.trim()
    const key = checkKey(topicId, card.key)
    if ((!answer && !idk) || busy || pendingChecks.has(key)) return
    stopListening()
    setPending(idk ? 'idk' : 'check')
    onCheck?.('checking')
    setError(null)
    setClarify(null)
    const reply = apiFetch<Submitted>(`/api/topics/${topicId}/recall`, {
      method: 'POST',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      json: {
        kind: card.kind,
        ...(card.objectiveIndex !== null ? { objectiveIndex: card.objectiveIndex } : {}),
        ...(card.conceptId ? { conceptId: card.conceptId } : {}),
        answer,
        ...(idk ? { idk: true } : {}),
        abandoned,
        mode: !idk && (voice || draftVoice) ? 'voice' : 'text',
      },
    }).finally(() => pendingChecks.delete(key))
    const check: PendingCheck = { text, idk, reply, follower: null, stays: studentStays() }
    pendingChecks.set(key, check)
    void follow(check)
  }

  const submit = () => send(false)
  const dontRemember = () => send(true)

  const inSheet = layout === 'sheet'
  const Heading = inSheet ? 'h2' : 'h3'
  const checked = !answering && feedback !== null
  const size = inSheet ? 'lg' : 'md'
  return (
    // The margin stands beside every block of the left column; the last row takes the height it needs, so the others keep their own.
    <section aria-labelledby={headingId} hidden={hidden} className={cn(inSheet && [sheet.step.row, checked ? 'lg:grid-rows-[auto_auto_1fr]' : 'lg:grid-rows-[auto_1fr]'])}>
      <div className={cn(inSheet && [sheet.step.print, 'pt-5 group-data-[attempt]/topic:max-sm:pt-3 lg:pt-9'])}>
        {label ? (
          <p className="mb-2 text-small text-fg-3" data-testid="recall-progress">
            {label}
          </p>
        ) : null}
        <Heading id={headingId} className={cn('text-fg', inSheet ? 'max-w-[36ch] text-pretty text-question' : 'text-body-strong')}>
          <MathText>{card.prompt}</MathText>
        </Heading>
        {checked ? (
          <CheckedAnswer feedback={feedback} />
        ) : (
          <div className="mt-5">
            {abandoned ? (
              <InlineAlert className="mb-4" tone="neutral">
                You opened the reading while this was open, so this answer won&apos;t count toward your score.
              </InlineAlert>
            ) : null}
            <Textarea
              aria-labelledby={headingId}
              value={text}
              rows={inSheet ? 6 : 5}
              maxRows={16}
              maxLength={MAX_RECALL_ANSWER_CHARS}
              placeholder="Write what you remember"
              className={cn('text-ink', inSheet && 'px-3.5 py-2.5 text-[17px] leading-7')}
              ref={focus.register('answer')}
              invalid={error !== null}
              onChange={(event) => change(event.target.value)}
            />
            {text.trim() && statusLabel(draft.status) ? <p className="mt-2 text-small text-fg-3">{statusLabel(draft.status)}</p> : null}
            {clarify ? (
              <InlineAlert className="mt-4" tone="neutral" icon={<Question />} title="Not enough to grade yet">
                {clarify}
              </InlineAlert>
            ) : null}
            {error ? (
              <InlineAlert className="mt-4" tone="danger">
                {error} Your answer is still here.
              </InlineAlert>
            ) : null}
            <AiBlockedNote className="mt-4" />
            <StepActions className="mt-4">
              <Button
                size={size}
                variant="primary"
                onClick={() => void submit()}
                loading={pending === 'check'}
                disabled={!text.trim() || !!blocked || busy}
                disabledReason={blocked ? 'AI is unavailable right now, so answers cannot be checked.' : busy ? undefined : 'Write a few words first.'}
              >
                Check
              </Button>
              <Button size={size} variant="ghost" className="max-sm:px-3" data-testid="recall-idk" onClick={() => void dontRemember()} loading={pending === 'idk'} disabled={busy}>
                I don&apos;t remember
              </Button>
              {feedback ? (
                <Button
                  variant="ghost"
                  size={size}
                  onClick={() => {
                    setAnswering(false)
                    focus.request('feedback')
                  }}
                >
                  Cancel
                </Button>
              ) : null}
              {canDictate ? (
                <IconButton
                  label={listening ? 'Stop dictating' : 'Dictate'}
                  icon={listening ? <MicrophoneSlash /> : <Microphone />}
                  aria-pressed={listening}
                  className={cn('ml-auto', listening && 'text-accent')}
                  onClick={toggleDictation}
                />
              ) : null}
            </StepActions>
          </div>
        )}
      </div>
      <div className={cn(inSheet ? [sheet.step.margin, checked ? 'lg:row-span-3' : 'lg:row-span-2', 'lg:pt-9', checked && 'max-lg:mt-4'] : checked && 'mt-6')}>
        {checked ? (
          <FeedbackNotes topicId={topicId} feedback={feedback} onFeedback={changeFeedback} regionRef={focus.register('feedback')} heading={inSheet ? 'h3' : 'h4'} />
        ) : inSheet ? (
          <>
            <p className="text-small text-fg-2">Gaps are fine. They show what to look at next.</p>
            <Scoring />
          </>
        ) : null}
      </div>
      {/* After the notes, so the keyboard goes from the feedback to the way on. On a wide screen it still sits under the answer. */}
      {checked ? (
        <div className={cn(inSheet && sheet.step.print)}>
          <StepActions className={inSheet ? 'mt-6' : 'mt-5'}>
            {wayOn}
            <Button
              variant="ghost"
              size={size}
              onClick={() => {
                setClarify(null)
                setError(null)
                setAnswering(true)
                focus.request('answer')
              }}
            >
              Answer again
            </Button>
          </StepActions>
          {text.trim() ? <p className="mt-2 text-small text-fg-2">What you wrote since then is kept. Answer again opens it.</p> : null}
        </div>
      ) : null}
      {children ? <div className={cn(inSheet && [sheet.step.print, 'pt-9 lg:pb-16'])}>{children}</div> : null}
    </section>
  )
}

const marksOf = (feedback: RecallFeedback) =>
  markAnswer(feedback.answer, [
    ...feedback.got.map((item) => ({ quote: item.quote, mark: 'right' as const })),
    ...feedback.wrong.map((item) => ({ quote: item.studentQuote, mark: 'wrong' as const })),
  ])

/** What the student wrote, once, in their own colour: a thin green line under the words that say something right, a thicker amber one under the words that do not. */
function CheckedAnswer({ feedback }: { feedback: RecallFeedback }) {
  if (feedback.idk) return <p className="mt-4 text-body text-fg-2">You said you don&apos;t remember this one yet.</p>
  const runs = marksOf(feedback) ?? [{ text: feedback.answer, mark: null }]
  return (
    // A long answer takes a smaller size, so what Margins says about it is not a screen away.
    <p data-testid="recall-submitted" className={cn('mt-4 whitespace-pre-wrap break-words text-ink', feedback.answer.length > 420 ? 'text-[16px] leading-8' : 'text-answer')}>
      <span className="sr-only">Your answer: </span>
      {runs.map((run, index) =>
        run.mark ? (
          <React.Fragment key={index}>
            <span className={run.mark === 'right' ? 'mark-right' : 'mark-wrong'}>{run.text}</span>
            <span className="sr-only">{run.mark === 'right' ? ' (covered)' : ' (not right)'}</span>
          </React.Fragment>
        ) : (
          run.text
        )
      )}
    </p>
  )
}

const COUNT_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']

/** "Two ideas are not right"; "One is missing" when a note above has already said it is ideas that are counted. */
function counted(count: number, what: string, short = false): string {
  const number = COUNT_WORDS[count] ?? String(count)
  return `${number}${short ? '' : count === 1 ? ' idea' : ' ideas'} ${count === 1 ? 'is' : 'are'} ${what}`
}

/** What Margins says about an answer, in the margin: what was covered, what is not right, what was missed (a question, never the answer), what happens now, and help on request. */
function FeedbackNotes({
  topicId,
  feedback,
  onFeedback,
  regionRef,
  heading,
}: {
  topicId: string
  feedback: RecallFeedback
  onFeedback: (feedback: RecallFeedback) => void
  regionRef: (element: HTMLElement | null) => void
  heading: 'h3' | 'h4'
}) {
  const [revealing, setRevealing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [moreOpen, setMoreOpen] = React.useState(false)
  const moreId = React.useId()
  const complete = !gapsIn(feedback)
  const marked = marksOf(feedback) !== null
  const pointers = feedback.help?.pointers ?? []
  const pointerFor = (conceptName: string) => pointers.find((pointer) => pointer.conceptName === conceptName)

  const lacking = new Set([...feedback.wrong, ...feedback.missed].map((item) => item.conceptName))
  const got = groupByConcept(feedback.got)
  const whole = got.filter((group) => !lacking.has(group.conceptName) && group.items.every((item) => !item.partial))
  const partly = got.filter((group) => !whole.includes(group))
  const wrongIdeas = new Set(feedback.wrong.map((item) => item.conceptName)).size
  // What a partly covered idea still lacks stands with it, so one idea is not counted in two notes.
  const partlyNames = new Set(partly.map((group) => group.conceptName))
  const gapsOf = (conceptName: string) => feedback.missed.filter((item) => item.conceptName === conceptName)
  const missed = groupByConcept(feedback.missed.filter((item) => !partlyNames.has(item.conceptName)))

  // Help on request: the explanation, an easier step and "Show me what I missed" wait behind "More help" until it is asked for.
  const hasHelpLinks = !!feedback.help && (!!feedback.help.explainer || !!feedback.help.easierStep)
  const showMoreHelp = !complete && (hasHelpLinks || feedback.revealed === null)
  // A first answer books a review of the question's ideas; one with the reading open, or a second try the same day, books nothing new.
  const after = feedback.abandoned
    ? "This answer didn't count toward your score, because the reading was open."
    : feedback.repeat === 'revealed'
      ? "This answer didn't count toward your score, because you had seen what you missed. Try again tomorrow."
      : feedback.repeat === 'seen'
        ? 'This was a second try after seeing feedback, so it counts as practice, not a fresh recall. Try again tomorrow.'
        : complete
          ? null
          : 'What you missed comes back in review, as a different question.'

  async function reveal() {
    if (revealing) return
    setRevealing(true)
    setError(null)
    try {
      const { revealed } = await apiFetch<{ revealed: RevealedClaim[] }>(`/api/topics/${topicId}/recall`, { method: 'PATCH', json: { attemptId: feedback.attemptId } })
      onFeedback({ ...feedback, revealed })
    } catch (caught) {
      setError(isApiError(caught) ? caught.message : 'Could not show that. Try again.')
    } finally {
      setRevealing(false)
    }
  }

  const quoted = (items: typeof feedback.got) =>
    marked
      ? null
      : items.map((item, index) => (
          <p key={index} className="mt-1">
            You wrote <span className="text-ink">“{item.quote}”</span>
          </p>
        ))

  return (
    <div ref={regionRef} role="region" aria-label="Feedback on your answer" className="flex flex-col gap-[22px] outline-none">
      {whole.length > 0 ? (
        <Note heading={heading} mark="right" title={complete ? 'You covered every idea this question asks about' : counted(whole.length, 'covered')}>
          <NameList names={whole.map((group) => group.conceptName)} />
          {quoted(whole.flatMap((group) => group.items))}
        </Note>
      ) : null}
      {partly.length > 0 ? (
        <Note heading={heading} mark="partly" title={counted(partly.length, 'partly covered', whole.length > 0)}>
          <ul className="flex flex-col gap-3">
            {partly.map((group) => (
              <li key={group.conceptName}>
                <NameList names={[group.conceptName]} />
                {quoted(group.items)}
                <Gaps items={gapsOf(group.conceptName)} pointer={pointerFor(group.conceptName)} />
              </li>
            ))}
          </ul>
        </Note>
      ) : null}
      {feedback.wrong.length > 0 ? (
        // On a phone what is not right comes first: it is what to act on, and the rest is a scroll away.
        <Note heading={heading} mark="notYet" title={counted(wrongIdeas, 'not right')} className="max-lg:-order-1">
          <ul className="flex flex-col gap-3.5">
            {feedback.wrong.map((item, index) => {
              const pointer = pointerFor(item.conceptName)
              return (
                <li key={index}>
                  <p>
                    {item.studentQuote ? (
                      <>
                        You wrote <span className="text-ink">“{item.studentQuote}”</span>.{' '}
                      </>
                    ) : null}
                    Your pages say:
                  </p>
                  <p className="font-print text-print-note text-fg">
                    “<LazyMarkdownInline>{quoteOnOneLine(item.sourceQuote)}</LazyMarkdownInline>”
                  </p>
                  {pointer ? <PointerLink pointer={pointer} /> : item.page !== null ? <p>{formatPages(item.page, null, item.unit)}</p> : null}
                </li>
              )
            })}
          </ul>
        </Note>
      ) : null}
      {feedback.idk ? (
        <Note heading={heading} title="Where to look">
          <ExpectedMiss surface="recall_idk" />
          <ul className="mt-1 flex flex-col gap-2">
            {pointers.map((pointer) => (
              <li key={pointer.conceptId}>
                <span className="block text-fg">
                  <MathText>{pointer.conceptName}</MathText>
                </span>
                <PointerLink pointer={pointer} />
              </li>
            ))}
          </ul>
        </Note>
      ) : missed.length > 0 ? (
        <Note heading={heading} mark="notYet" title={counted(missed.length, 'missing', got.length + feedback.wrong.length > 0)}>
          <ul className="flex flex-col gap-3">
            {missed.map((group) => (
              <li key={group.conceptName}>
                <Gaps items={group.items} pointer={pointerFor(group.conceptName)} />
              </li>
            ))}
          </ul>
        </Note>
      ) : null}
      {feedback.revealed ? (
        <Note heading={heading} title="What your pages say">
          <ul className="flex flex-col gap-3">
            {feedback.revealed.map((item) => (
              <li key={item.claimId}>
                <p className="font-print text-print-note text-fg">
                  <MathText>{item.text}</MathText>
                </p>
                {item.page !== null ? <p>{formatPages(item.page, null, item.unit)}</p> : null}
              </li>
            ))}
          </ul>
          <p className="mt-2">Seeing these is recorded as help, so it doesn&apos;t add to your score.</p>
        </Note>
      ) : null}
      {error ? <InlineAlert tone="danger">{error}</InlineAlert> : null}
      {after ? (
        <Note heading={heading} title="What happens now">
          {after}
        </Note>
      ) : null}
      {showMoreHelp ? (
        <div className="-mt-2">
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-controls={moreId}
            className="inline-flex min-h-8 items-center gap-1 rounded-chip text-small text-fg-2 hover:text-fg pointer-coarse:min-h-11"
            onClick={() => setMoreOpen((current) => !current)}
          >
            More help
            <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', moreOpen && 'rotate-180')} />
          </button>
          <div id={moreId} hidden={!moreOpen} className="mt-1 flex flex-col items-start gap-1">
            <HelpLinks help={feedback.help} />
            {feedback.revealed === null ? (
              <Button variant="link" size="sm" className="px-0 pointer-coarse:min-h-11" loading={revealing} onClick={() => void reveal()}>
                Show me what I missed
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function NameList({ names }: { names: string[] }) {
  return (
    <p>
      {names.map((name, index) => (
        <React.Fragment key={name}>
          {index > 0 ? ', ' : ''}
          <MathText>{name}</MathText>
        </React.Fragment>
      ))}
    </p>
  )
}

type Pointer = HelpAfterMiss['pointers'][number]

const HELP_LINK = 'inline-flex min-h-8 items-center rounded-chip text-small text-accent underline underline-offset-2 hover:text-accent-hover pointer-coarse:min-h-11'

/** "Look again at p. 5": a real link to the reader at the idea's first passage; opening it records the instruction (spec 18.5). */
function PointerLink({ pointer, text }: { pointer: Pointer; text?: string }) {
  return (
    <Link href={pointer.href} data-testid="recall-pointer" className={HELP_LINK}>
      {text ?? `Look again at ${pointer.page !== null ? formatPages(pointer.page, null, pointer.unit) : asTitle(pointer.conceptName)}`}
    </Link>
  )
}

/** The grader's pointer, "Look again at p. 5: What does each bucket hold?", as its place and its question; either can be missing. */
function splitPointer(text: string): { place: string | null; question: string | null } {
  const both = text.match(/^(Look again (?:at|in) [^:]{1,40}):\s+(\S[\s\S]*)$/)
  if (both) return { place: both[1], question: both[2] }
  return /^Look again at /.test(text) ? { place: text, question: null } : { place: null, question: text }
}

/** What an idea still lacks: a question for each gap, never the answer, then the place in the student's pages to look, once per place. */
function Gaps({ items, pointer }: { items: RecallFeedback['missed']; pointer: Pointer | undefined }) {
  if (items.length === 0) return pointer ? <PointerLink pointer={pointer} /> : null
  const parts = items.map((item) => ({ id: item.claimId, ...splitPointer(item.pointer) }))
  const places = [...new Set(parts.map((part) => part.place))]
  return (
    <>
      {parts.map((part) =>
        part.question ? (
          <p key={part.id} className="mt-1 first:mt-0">
            <MathText>{part.question}</MathText>
          </p>
        ) : null
      )}
      {pointer
        ? places.map((place, index) => <PointerLink key={index} pointer={pointer} text={place ?? undefined} />)
        : places.map((place, index) => (place ? <p key={index}>{place}</p> : null))}
    </>
  )
}

/** The explanation, and an easier step where the idea has failed before (spec 18.3). */
function HelpLinks({ help, className }: { help: HelpAfterMiss | null; className?: string }) {
  if (!help || (!help.explainer && !help.easierStep)) return null
  return (
    <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-1', className)}>
      {help.explainer ? (
        <Link href={help.explainer.href} data-testid="recall-explainer-link" className={HELP_LINK}>
          {help.explainer.ready ? 'Read the explanation' : 'Open the explanation'}
        </Link>
      ) : null}
      {help.easierStep ? (
        <Link href={help.easierStep.href} className={HELP_LINK}>
          {help.easierStep.label}
        </Link>
      ) : null}
    </div>
  )
}
