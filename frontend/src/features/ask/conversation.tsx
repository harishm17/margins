'use client'

import * as React from 'react'
import Link from 'next/link'
import { ChatCircleText, Files, WarningCircle } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { InlineAlert } from '@/components/ui/inline-alert'
import type { SelectOption } from '@/components/ui/select'
import { Skeleton, SkeletonText } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { asTitle } from '@/lib/format'
import { Composer } from './composer'
import { AssistantBlock, FailureBlock, LiveAnswer, UserBubble } from './messages'
import { WORKED_EXAMPLE_REQUEST } from '@/lib/ask/tutor-message'
import type { AskChat } from './use-ask-chat'
import { studentStays } from '@/lib/hooks/use-focus'
import { useAiStatus } from '@/features/ai/ai-status'

type ConversationProps = {
  chat: AskChat
  courseId: string
  variant: 'page' | 'sheet'
  hasMaterials: boolean
  /** Fills the question box without sending it. */
  initialDraft?: string
  examples: string[]
  /** The concept the conversation starts from (the knowledge map's "Ask about this"). */
  conceptName?: string
  scopeOptions?: SelectOption[]
  scope?: string
  onScopeChange?: (scope: string) => void
  fixedScope?: string
  /** Shown in the sheet's empty state, e.g. "Graph traversal". */
  topicName?: string
  /** The draft key before the first message: a conversation of its own, so the sheet of one topic and the page do not share a box. */
  draftNewKey?: string
}

const NEAR_BOTTOM = 160
/** Suggested questions a phone shows before "More suggestions". */
const PHONE_SUGGESTIONS = 2

/** Ask guides rather than tells: a question gets a pointer and a question back, and every claim carries its source. */
const GUIDE_LINE = 'It guides you toward the answer with questions and hints, and everything it says comes from your files, with sources.'

/** Messages, empty states and the composer. The page and the sheet both render this. */
export function Conversation({
  chat,
  courseId,
  variant,
  hasMaterials,
  initialDraft,
  examples,
  conceptName,
  scopeOptions,
  scope,
  onScopeChange,
  fixedScope,
  topicName,
  draftNewKey = 'new',
}: ConversationProps) {
  const { messages, live, sending, loadingThread, loadError, workedAllowed, send, stop, retry, editFailed, recover, edit, subscribeAccepted, subscribeRejected, threadId } = chat
  const [moreSuggestions, setMoreSuggestions] = React.useState(false)
  const { blocked } = useAiStatus()
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const stickRef = React.useRef(true)
  const drawingRef = React.useRef(false)
  // How far down the messages were, and how far down they could go, when last looked at: here, or in the last scroll event.
  const topRef = React.useRef(0)
  const endRef = React.useRef(0)
  // How far the student has moved up since the following last started. It adds up over many small moves.
  const movedUpRef = React.useRef(0)
  const isSheet = variant === 'sheet'

  const empty = messages.length === 0 && !live && !loadingThread && !loadError
  const noMaterials = !hasMaterials && empty
  const liveLength = live?.answer.text.length ?? 0

  const follow = React.useCallback(() => {
    stickRef.current = true
    movedUpRef.current = 0
  }, [])

  // Another conversation starts at its own end, wherever the last one was left.
  React.useEffect(() => {
    if (loadingThread) follow()
  }, [follow, loadingThread])

  // Follow the answer while the student is at the bottom; leave them alone once they scroll up.
  const toEnd = React.useCallback(() => {
    const el = scrollRef.current
    if (!el || !stickRef.current || empty) return
    el.scrollTop = el.scrollHeight
    topRef.current = el.scrollTop
    endRef.current = el.scrollHeight - el.clientHeight
  }, [empty])
  // With no messages yet there is no end to follow: a short screen starts at the heading.
  React.useEffect(() => {
    if (empty && scrollRef.current) scrollRef.current.scrollTop = 0
  }, [empty])
  React.useEffect(() => {
    toEnd()
    drawingRef.current = true
  }, [toEnd, messages.length, liveLength, live?.answer.status])

  // What was added can still grow as it is drawn (the markdown loads on its own), so the end is kept in view until the student
  // presses something in the messages: what opens under their press is theirs, and is not followed.
  React.useEffect(() => {
    const content = contentRef.current
    if (!content) return
    const observer = new ResizeObserver(() => {
      if (drawingRef.current) toEnd()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [toEnd])
  const onPress = () => {
    drawingRef.current = false
  }

  // Escape stops an answer wherever the focus is.
  React.useEffect(() => {
    if (!sending) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) stop()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sending, stop])

  // Only the student moves the messages up, whatever they do it with (wheel, touch, keys, the scroll bar), so a move up is what
  // stops the following. The distance to the end does not: the event for a scroll made here comes a moment later, and by then
  // the reply may have grown. Being put back at the end by messages that got shorter, or a box that got taller, is not a move
  // up either. A drag can be slower than a pixel for each event, and the reply puts the end back in view between them, so what
  // counts is the sum of the moves.
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const end = el.scrollHeight - el.clientHeight
    const top = Math.min(el.scrollTop, end)
    const moved = top - topRef.current
    const putBack = end - top <= 1 && end < endRef.current
    topRef.current = top
    endRef.current = end
    if (moved < 0 && !putBack) {
      movedUpRef.current -= moved
      if (movedUpRef.current > 1) stickRef.current = false
    } else if (putBack || (moved > 0 && end - top < NEAR_BOTTOM)) {
      follow()
    }
  }

  // Set by a question asked here, so a conversation that was only opened moves nothing.
  const staysRef = React.useRef<(() => boolean) | null>(null)
  const ask = (question: string, requestId?: string) => {
    follow()
    staysRef.current = studentStays()
    void send(question, requestId)
  }
  // The follow-up buttons belong to the last reply, and only while nothing is being written.
  const lastMessageId = messages[messages.length - 1]?.id

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} data-ask-messages="" onScroll={onScroll} onPointerDown={onPress} onKeyDown={onPress} className="relative min-h-0 flex-1 overflow-y-auto">
        <div ref={contentRef} className={cn('mx-auto flex min-h-full w-full max-w-[720px] flex-col px-4 py-6', !isSheet && 'md:px-6')}>
          {loadingThread ? (
            <div role="status" aria-busy="true" aria-label="Loading conversation" className="flex flex-col gap-8">
              <Skeleton className="ml-auto h-10 w-2/3 rounded-card" />
              <SkeletonText lines={5} />
            </div>
          ) : loadError ? (
            <InlineAlert tone="danger" icon={<WarningCircle />}>
              {loadError}
            </InlineAlert>
          ) : noMaterials ? (
            <div className="my-auto">
              <EmptyState
                icon={<Files />}
                title="Add materials to start asking"
                action={
                  <Button asChild variant="primary">
                    <Link href={`/courses/${courseId}/materials`}>Go to materials</Link>
                  </Button>
                }
              >
                Answers come only from your files, so upload your lecture notes first.
              </EmptyState>
            </div>
          ) : empty ? (
            <div className="my-auto flex flex-col items-center py-8 text-center">
              {isSheet ? (
                <>
                  <span aria-hidden="true" className="grid size-10 place-items-center rounded-card bg-surface-2 text-fg-2 [&>svg]:size-5">
                    <ChatCircleText />
                  </span>
                  <h2 className="mt-4 text-subheading text-fg">Ask about {topicName ?? 'this topic'}</h2>
                </>
              ) : (
                <h2 className="text-title text-fg">Ask your materials</h2>
              )}
              <p className="mt-1.5 max-w-[52ch] text-body text-fg-2">
                {conceptName ? `Your next question is about ${asTitle(conceptName)}. ${GUIDE_LINE}` : GUIDE_LINE}
              </p>
              <ul className="mt-6 flex w-full max-w-[560px] flex-col gap-2 max-sm:mt-4" aria-label="Suggested questions">
                {examples.map((question, index) => (
                  // A phone shows two one-line suggestions so the box is in reach; the rest sit behind "More suggestions". Wider screens show all.
                  <li key={question} className={cn(index >= PHONE_SUGGESTIONS && !moreSuggestions && 'max-sm:hidden')}>
                    <button
                      type="button"
                      title={question}
                      onClick={() => ask(question)}
                      className="w-full rounded-control border border-border bg-surface px-3.5 py-2.5 text-left text-body text-fg-2 transition-[background-color,border-color,color] duration-120 hover:border-border-strong hover:bg-surface-2 hover:text-fg pointer-coarse:min-h-11 max-sm:py-3"
                    >
                      {question}
                    </button>
                  </li>
                ))}
              </ul>
              {examples.length > PHONE_SUGGESTIONS && !moreSuggestions ? (
                <Button variant="link" size="sm" className="mt-2 sm:hidden pointer-coarse:min-h-11" aria-expanded={false} onClick={() => setMoreSuggestions(true)}>
                  More suggestions
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-8">
              {messages.map((message) =>
                message.kind === 'user' ? (
                  <UserBubble key={message.id} text={message.text} />
                ) : message.kind === 'assistant' ? (
                  <AssistantBlock
                    key={message.id}
                    message={message}
                    moves={{
                      last: message.id === lastMessageId && !live,
                      workedAllowed,
                      followsReply: () => staysRef.current?.() ?? false,
                      disabled: sending || !!blocked,
                      onAsk: (question) => ask(question),
                      onWorked: () => ask(WORKED_EXAMPLE_REQUEST),
                    }}
                  />
                ) : (
                  <FailureBlock
                    key={message.id}
                    message={message}
                    disabled={sending || !!blocked}
                    onRetry={() => {
                      follow()
                      staysRef.current = studentStays()
                      retry(message.id)
                    }}
                    onEdit={() => editFailed(message.id)}
                  />
                )
              )}
              {live ? <LiveAnswer turn={live} /> : null}
            </div>
          )}
        </div>
      </div>

      {noMaterials ? null : (
        <div className={cn('shrink-0 px-4 pb-4 pt-2', !isSheet && 'md:px-6 md:pb-6')}>
          <div className="mx-auto w-full max-w-[720px]">
            <Composer
              onSend={ask}
              onStop={stop}
              sending={sending}
              scopeOptions={scopeOptions}
              scope={scope}
              onScopeChange={onScopeChange}
              fixedScope={fixedScope}
              disabled={loadingThread}
              autoFocus={!isSheet}
              initialValue={initialDraft}
              draft={{ courseId, key: threadId ?? draftNewKey }}
              subscribeAccepted={subscribeAccepted}
              subscribeRejected={subscribeRejected}
              hasMessages={messages.some((message) => message.kind === 'assistant')}
              edit={edit}
              onRecovered={recover}
            />
          </div>
        </div>
      )}
    </div>
  )
}
