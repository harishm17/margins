'use client'

import * as React from 'react'
import { ArrowDown, ArrowRight, FilePdf } from '@phosphor-icons/react/dist/ssr'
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

/**
 * Moves from room 1 to each room by the shortest route, row by row; null is a locked room. Room 3 looks near and is the
 * farthest, at 10. The opposite corner, the likely guess, is 6.
 */
const MOVES = [0, null, 10, 9, 1, 2, null, 8, 2, null, 6, 7, 3, 4, 5, 6]
const SIDE = 4
const CELL = 49
const ANSWER = 3

const CHOICES = ['3', '4', '13', '16']

type Try = { said: string; result: 'right' | 'wrong' | 'unknown' }

const DISTANCES = MOVES.flatMap((moves, i) => (moves === null ? [] : [`room ${i + 1}, ${moves}`])).join('; ')

/** The rooms by number, then, once there is an answer, by how many moves away each one is. */
function Rooms({ found }: { found: boolean }) {
  return (
    <figure className="lg:mb-[22px] lg:mt-5 lg:w-72">
      <svg
        viewBox="0 0 199 199"
        role="img"
        aria-label={
          found
            ? `Moves from room 1 to each room: ${DISTANCES}.`
            : 'A 4 by 4 grid of rooms numbered 1 to 16, row by row. You are in room 1. Rooms 2, 7 and 10 are locked.'
        }
        className="block w-full"
      >
        {MOVES.map((moves, index) => {
          const room = index + 1
          const x = (index % SIDE) * CELL + 1.5
          const y = Math.floor(index / SIDE) * CELL + 1.5
          const marked = found && room === ANSWER
          return (
            <g key={room}>
              <rect
                x={x}
                y={y}
                width={CELL}
                height={CELL}
                className={cn('stroke-border-strong', room === 1 ? 'fill-fg' : moves === null ? 'fill-surface-3' : 'fill-surface')}
              />
              {/* Inside the cell, so it reads as Margins marking the room, not as the visitor picking it. */}
              {marked ? (
                <rect x={x + 3} y={y + 3} width={CELL - 6} height={CELL - 6} strokeWidth="2" vectorEffect="non-scaling-stroke" className="fill-accent-soft stroke-accent" />
              ) : null}
              {moves === null ? (
                <g transform={`translate(${x + 13.5} ${y + 12})`}>
                  <rect x="2" y="10" width="18" height="13" rx="2" className="fill-fg-3" />
                  <path d="M6 10V7a5 5 0 0 1 10 0v3" fill="none" strokeWidth="2" className="stroke-fg-3" />
                </g>
              ) : (
                <text
                  x={x + CELL / 2}
                  y={y + CELL / 2 + 1}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={cn('text-[21px] font-medium lg:text-[13px]', room === 1 ? 'fill-canvas' : marked ? 'fill-fg' : 'fill-fg-2')}
                >
                  {found ? moves : room}
                </text>
              )}
            </g>
          )
        })}
      </svg>
      {found ? <figcaption className="mt-1.5 text-small text-fg-2">Moves from room 1</figcaption> : null}
    </figure>
  )
}

const EXPLANATION =
  'Room 3 is the farthest: two squares from you, but 10 moves away. Room 16, in the opposite corner, is only 6. Breadth-first search works outward one move at a time, so it gets to room 3 last.'

/** What the visitor said, then the way to the answer. The explanation is the same after any try, so no try is a dead end. */
function Verdict({ attempt }: { attempt: Try }) {
  return (
    <>
      <p className="flex items-baseline gap-2.5 text-[17px] leading-6">
        <span className="text-small text-fg-2">You answered</span>{' '}
        <strong className="font-semibold text-ink">{attempt.said}</strong>
      </p>
      <p className="mt-3 border-t border-border pt-3 text-pretty text-[15px] leading-6 text-fg">
        {attempt.result === 'right' ? (
          <strong className="font-semibold text-accent">Correct.</strong>
        ) : attempt.result === 'wrong' ? (
          <strong className="font-semibold">Not quite.</strong>
        ) : null}{' '}
        {EXPLANATION}
      </p>
      <p className="mt-2 text-[15px] leading-6 text-fg-2 max-lg:hidden">Page 4 is open, with the line you need marked.</p>
      <Button asChild variant="link" className="mt-2 px-0 text-[15px] lg:hidden">
        <a href="#page-4">
          Read page 4 <ArrowDown aria-hidden="true" className="ml-1 size-4" />
        </a>
      </Button>
    </>
  )
}

/** The page the question is about: covered until the first try, and the same height before and after. */
function CoveredPage({ open }: { open: boolean }) {
  return (
    <div className={cn('border-t border-border-strong pt-3 lg:mt-[52px]', open ? 'mt-4' : 'mt-10')}>
      <p className="flex items-center gap-2 text-small text-fg-2">
        <FilePdf aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0">week4-graph-traversal.pdf</span>
        <span className="tabular ml-auto shrink-0 text-fg-3">p. 4</span>
      </p>
      <div id="page-4" className="scroll-mt-4">
        <h2 className="mt-[18px] font-print text-print-heading text-fg">Breadth-first search</h2>
        <div className="mt-2 grid lg:min-h-[120px]">
          {open ? null : (
            // Still lines and a sentence that says how to see the page: it is covered, not loading.
            <div data-try-cover className="z-[1] col-start-1 row-start-1 -mx-4 h-[120px] border-b border-border-strong bg-surface px-4 pt-3.5">
              <p className="flex items-center gap-1.5 text-[15px] font-medium leading-6 text-fg-2">
                Try the question to reveal page 4
                <ArrowRight aria-hidden="true" className="size-4 shrink-0 max-lg:hidden" />
              </p>
              <div aria-hidden="true" className="mt-3 flex flex-col gap-3 *:h-2 *:bg-surface-3">
                <span className="w-[88%]" />
                <span className="w-[94%]" />
                <span className="w-[61%]" />
              </div>
            </div>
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
    </div>
  )
}

export function TryIt({ intro, start }: { intro: React.ReactNode; start: React.ReactNode }) {
  const [attempt, setAttempt] = React.useState<Try | null>(null)
  const [missing, setMissing] = React.useState(false)
  const firstChoice = React.useRef<HTMLInputElement>(null)
  const result = React.useRef<HTMLDivElement>(null)

  function check(form: FormData) {
    const answer = form.get('answer')
    if (form.get('unknown') !== null) setAttempt({ said: "I don't know", result: 'unknown' })
    else if (typeof answer === 'string') setAttempt({ said: `Room ${answer}`, result: Number(answer) === ANSWER ? 'right' : 'wrong' })
    else {
      setMissing(true)
      firstChoice.current?.focus()
    }
  }

  // The choices go when the result takes their place, so focus moves to the result, which a screen reader then reads.
  React.useEffect(() => {
    if (attempt) result.current?.focus({ preventScroll: true })
  }, [attempt])

  return (
    // Stacked, the page follows the answer that opened it, and the way to sign up comes after what it is about.
    <div className={cn(sheet.landing.row, 'flex flex-col pt-6 lg:grid-rows-[auto_auto_1fr] lg:pt-12')}>
      <div className={sheet.landing.print}>
        <noscript>
          <style>{'[data-try-cover],[data-try-form]{display:none!important}[data-try-page]{visibility:visible!important}'}</style>
        </noscript>
        {intro}
      </div>
      <section aria-labelledby="try-question" className={cn(sheet.landing.margin, 'max-lg:mt-6 lg:row-span-3 lg:row-start-1')}>
        <p className="text-small text-fg-3">Before you read page 4</p>
        <div className="mt-1 grid grid-cols-[minmax(0,1fr)_132px] items-start gap-3.5 max-[359px]:grid-cols-1 sm:grid-cols-[minmax(0,1fr)_176px] sm:gap-8 lg:mt-1.5 lg:block">
          <div>
            <p className="text-pretty text-body text-fg-2">You are in room 1, and three rooms are locked. Move up, down, left or right.</p>
            <p id="try-question" className="mt-2 text-pretty text-[17px] font-bold leading-[23px] text-fg">
              Which room takes the most moves to reach by the shortest route?
            </p>
          </div>
          <div className="max-[359px]:w-[132px]">
            <Rooms found={attempt !== null} />
          </div>
        </div>
        <noscript>
          <p className="mt-4 text-[15px] leading-6 text-fg lg:mt-0">
            {EXPLANATION}
          </p>
        </noscript>
        {attempt ? (
          <div ref={result} tabIndex={-1} className="mt-4 outline-none lg:mt-0">
            <Verdict attempt={attempt} />
          </div>
        ) : (
          <form data-try-form action={check} noValidate className="mt-4 lg:mt-0">
            <fieldset aria-describedby={missing ? 'try-missing' : undefined}>
              <legend className="mb-1.5 text-small text-fg-2">Room</legend>
              <div className="grid max-w-[336px] grid-cols-4 gap-2">
                {CHOICES.map((choice, index) => (
                  <label
                    key={choice}
                    className="relative flex h-11 cursor-pointer items-center justify-center rounded-control border border-control bg-surface text-[17px] font-medium text-fg hover:bg-surface-2 has-checked:border-ink-line has-checked:text-ink has-checked:ring-1 has-checked:ring-inset has-checked:ring-ink-line has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent"
                  >
                    <input
                      ref={index === 0 ? firstChoice : undefined}
                      type="radio"
                      name="answer"
                      value={choice}
                      onChange={() => setMissing(false)}
                      className="absolute inset-0 cursor-pointer appearance-none rounded-control outline-none"
                    />
                    {choice}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button type="submit" size="lg" className="min-h-11 border-control">
                Check
              </Button>
              <Button type="submit" name="unknown" value="1" variant="ghost" size="lg" className="min-h-11 px-3">
                I don&apos;t know
              </Button>
            </div>
            <p id="try-missing" role="status" className="mt-2 text-small text-fg-2 empty:hidden">
              {missing ? 'Pick a room first.' : null}
            </p>
          </form>
        )}
      </section>
      <div className={cn(sheet.landing.print, 'lg:mt-[26px]', attempt ? 'mt-6 max-lg:order-2' : 'mt-7')}>{start}</div>
      <div className={cn(sheet.landing.print, attempt && 'max-lg:order-1')}>
        <CoveredPage open={attempt !== null} />
      </div>
    </div>
  )
}
