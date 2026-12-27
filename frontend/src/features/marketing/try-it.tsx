'use client'

import * as React from 'react'
import { BookOpenText, FilePdf } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { sheet } from '@/components/ui/margin-sheet'
import { cn } from '@/lib/utils'

/**
 * The first screen of the landing page: one real question before the page that answers it, the way a topic starts in
 * the app. Any try opens the page: a right answer, a wrong one or "I don't know".
 *
 * Everything runs in the browser. Nothing is sent or stored. The form uses a function action, so an answer given
 * before the page's JavaScript has loaded is replayed by React once it has, instead of reloading the page. With no
 * JavaScript at all the <noscript> style below shows the page text and hides the form.
 */

/** Row by row; you stand in 1, 5 is locked. The rooms exactly two moves away are 3 and 7. */
const ROOMS = [1, 2, 3, 4, 5, 6, 7, 8, 9]
const LOCKED = 5
const ANSWER_ROOMS = [3, 7]
const CELL = 65

type Try = { said: string; result: 'right' | 'wrong' | 'unknown' }

const isRight = (answer: string) => ['2', 'two'].includes(answer.toLowerCase())

function Rooms({ found }: { found: boolean }) {
  // A cell's own outline is drawn over its neighbours', so the outlined cells come last.
  const raised = (room: number) => room === 1 || (found && ANSWER_ROOMS.includes(room))
  return (
    <svg
      viewBox="0 0 198 198"
      role="img"
      aria-label="A 3 by 3 grid of rooms numbered 1 to 9. You are in room 1. Room 5 is locked. You can move up, down, left or right."
      className="w-full lg:mb-[22px] lg:mt-5 lg:w-72"
    >
      {[...ROOMS]
        .sort((a, b) => Number(raised(a)) - Number(raised(b)))
        .map((room) => {
          const x = ((room - 1) % 3) * CELL + 1.5
          const y = Math.floor((room - 1) / 3) * CELL + 1.5
          const hit = found && ANSWER_ROOMS.includes(room)
          return (
            <g key={room}>
              <rect
                x={x}
                y={y}
                width={CELL}
                height={CELL}
                className={cn(
                  room === LOCKED ? 'fill-surface-3' : 'fill-surface',
                  hit ? 'stroke-ink-line stroke-2' : room === 1 ? 'stroke-fg stroke-[1.5]' : 'stroke-border-strong'
                )}
              />
              {room === LOCKED ? (
                <g transform={`translate(${x + 21} ${y + 20})`}>
                  <rect x="2" y="10" width="18" height="13" rx="2" className="fill-fg-3" />
                  <path d="M6 10V7a5 5 0 0 1 10 0v3" fill="none" strokeWidth="2" className="stroke-fg-3" />
                </g>
              ) : (
                <text
                  x={x + CELL / 2}
                  y={y + CELL / 2 + 1}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={cn('text-[22px] font-medium lg:text-[13px]', hit ? 'fill-ink' : room === 1 ? 'fill-fg' : 'fill-fg-2')}
                >
                  {room}
                </text>
              )}
            </g>
          )
        })}
    </svg>
  )
}

function Verdict({ attempt, onAgain }: { attempt: Try; onAgain: () => void }) {
  return (
    <>
      <p className="flex items-baseline gap-2.5 text-[17px] leading-6">
        <span className="text-small text-fg-2">You answered</span>{' '}
        <strong className="font-semibold text-ink">{attempt.said}</strong>
      </p>
      <p className="mt-3 border-t border-border pt-3 text-[15px] leading-6 text-fg">
        {attempt.result === 'right' ? (
          <>
            <strong className="font-semibold text-accent">Correct.</strong> Rooms 3 and 7 are both two moves away. You just ran a breadth-first search.
            Page 4 is open, with the line that says why it works.
          </>
        ) : (
          <>
            {attempt.result === 'wrong' ? (
              <>
                <strong className="font-semibold text-warning-soft-fg">Not quite.</strong> Check the neighbours of rooms 2 and 4, and remember that room 5
                is locked.
              </>
            ) : (
              'Not knowing is a place to start.'
            )}{' '}
            Page 4 is open, with the line you need marked.
          </>
        )}
      </p>
      {attempt.result === 'right' ? null : (
        <Button variant="link" className="mt-2 px-0 text-[15px]" onClick={onAgain}>
          Try again
        </Button>
      )}
    </>
  )
}

/** The page the question is about: covered until the first try, and the same height before and after. */
function CoveredPage({ open }: { open: boolean }) {
  return (
    <div className="mt-10 border-t border-border-strong pt-3 lg:mt-[52px]">
      <p className="flex items-center gap-2 text-small text-fg-2">
        <FilePdf aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0">week4-graph-traversal.pdf</span>
        <span className="tabular ml-auto shrink-0 text-fg-3">p. 4</span>
      </p>
      <h2 className="mt-[18px] font-print text-print-heading text-fg">Breadth-first search</h2>
      <div className="mt-2 grid min-h-[156px]">
        {open ? null : (
          <p
            data-try-cover
            className="z-[1] col-start-1 row-start-1 flex items-center gap-2.5 rounded-[4px] bg-surface-3 px-6 text-[15px] font-medium leading-6 text-fg-2"
          >
            <BookOpenText aria-hidden="true" className="size-5 shrink-0 text-fg-3" />
            Page 4 opens when you have tried the question.
          </p>
        )}
        <p data-try-page className={cn('col-start-1 row-start-1 text-pretty font-print text-print text-fg', open ? 'animate-lift' : 'invisible')}>
          BFS discovers vertices in order of their distance from the source <i>s</i>.{' '}
          <mark className="rounded-[2px] bg-accent-soft box-decoration-clone py-0.5 text-inherit">
            Every vertex at distance <i>k</i> is dequeued before any vertex at distance <i>k</i> + 1
          </mark>
          , so <i>d</i>[<i>v</i>] is the length of a shortest path{' '}
          <span className="whitespace-nowrap">
            from <i>s</i> to <i>v</i>.
          </span>
        </p>
      </div>
    </div>
  )
}

export function TryIt({ intro, start }: { intro: React.ReactNode; start: React.ReactNode }) {
  const [attempt, setAttempt] = React.useState<Try | null>(null)
  // The page stays open once it has been opened: trying again does not take it away.
  const [open, setOpen] = React.useState(false)
  const input = React.useRef<HTMLInputElement>(null)
  const result = React.useRef<HTMLDivElement>(null)
  const retrying = React.useRef(false)

  function check(form: FormData) {
    const unknown = form.get('unknown') !== null
    const answer = String(form.get('answer') ?? '').trim()
    if (!unknown && !answer) {
      input.current?.focus()
      return
    }
    setAttempt(unknown ? { said: "I don't know", result: 'unknown' } : { said: answer, result: isRight(answer) ? 'right' : 'wrong' })
    setOpen(true)
  }

  // The field goes when the result takes its place, so focus moves to the result (which a screen reader then reads) and
  // back to the field on "Try again". Never on the first render.
  React.useEffect(() => {
    if (attempt) result.current?.focus({ preventScroll: true })
    else if (retrying.current) input.current?.focus({ preventScroll: true })
    retrying.current = false
  }, [attempt])

  return (
    <div className={cn(sheet.landing.row, 'pb-14 pt-6 lg:grid-rows-[auto_auto_1fr] lg:pb-9 lg:pt-12')}>
      <div className={sheet.landing.print}>
        <noscript>
          <style>{'[data-try-cover],[data-try-form]{display:none!important}[data-try-page]{visibility:visible!important}'}</style>
        </noscript>
        {intro}
      </div>
      <section aria-labelledby="try-question" className={cn(sheet.landing.margin, 'max-lg:mt-6 lg:row-span-3 lg:row-start-1')}>
        <p className="text-small text-fg-3">Before you read page 4</p>
        <div className="mt-1 grid grid-cols-[minmax(0,1fr)_116px] items-start gap-3.5 max-[359px]:grid-cols-1 sm:grid-cols-[minmax(0,1fr)_176px] sm:gap-8 lg:mt-1.5 lg:block">
          <p id="try-question" className="text-pretty text-[16px] font-medium leading-6 text-fg lg:text-[18px] lg:leading-[27px]">
            You start in room 1. Room 5 is locked. How many rooms are exactly two moves away?
          </p>
          <div className="max-[359px]:w-[116px]">
            <Rooms found={attempt?.result === 'right'} />
          </div>
        </div>
        {attempt ? (
          <div ref={result} tabIndex={-1} className="mt-4 outline-none lg:mt-0">
            <Verdict
              attempt={attempt}
              onAgain={() => {
                retrying.current = true
                setAttempt(null)
              }}
            />
          </div>
        ) : (
          <form data-try-form action={check} noValidate className="mt-4 flex flex-wrap gap-2 lg:mt-0">
            <label htmlFor="try-answer" className="sr-only">
              Your answer
            </label>
            <input
              ref={input}
              id="try-answer"
              name="answer"
              inputMode="numeric"
              autoComplete="off"
              maxLength={12}
              className="h-11 w-[104px] rounded-control border border-control bg-surface px-3.5 text-[17px] font-medium text-ink focus-visible:outline-offset-1 max-[359px]:w-20"
            />
            <Button type="submit" size="lg" className="min-h-11 border-control">
              Check
            </Button>
            <Button type="submit" name="unknown" value="1" variant="ghost" size="lg" className="min-h-11 px-3">
              I don&apos;t know
            </Button>
          </form>
        )}
      </section>
      <div className={cn(sheet.landing.print, 'mt-7 lg:mt-[26px]')}>{start}</div>
      <div className={sheet.landing.print}>
        <CoveredPage open={open} />
      </div>
    </div>
  )
}
