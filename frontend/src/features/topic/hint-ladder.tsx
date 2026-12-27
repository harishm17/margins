'use client'

import * as React from 'react'
import { CaretDown } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { canOpenHint } from '@/lib/learning/help-policy'
import { cn } from '@/lib/utils'
import { hintCostCopy } from './practice-state'

/** The three authored hints, in ladder order: the button that opens each, and its name once it is open or while it waits. */
const HINTS = [
  { action: 'Show where to look', title: 'Where to look' },
  { action: 'Show the first step', title: 'The first step' },
  { action: 'Show the method', title: 'The method' },
] as const

type HintIndex = 0 | 1 | 2

/**
 * The hint ladder under an answer. Opened hints stay as rows, the next one in order is a button with what it costs beside it,
 * and the ones after it are only named. Which hint may open, and what it costs, is the help policy's answer, not this list's.
 */
export function HintLadder({
  hints,
  available,
  opened,
  attempted,
  failedFirstTry,
  onOpen,
}: {
  hints: string[]
  /** The step's hints, in order. Content from before the rungs has fewer than three. */
  available: number[]
  opened: number[]
  attempted: boolean
  failedFirstTry: boolean
  onOpen: (index: HintIndex) => void
}) {
  // Rows the student opened or closed by hand; without a choice only the newest is open.
  const [toggled, setToggled] = React.useState<Record<number, boolean>>({})
  const costId = React.useId()
  const headingId = React.useId()
  const lastRef = React.useRef<HTMLButtonElement>(null)
  if (available.length === 0) return null
  const next = available.find((index) => !opened.includes(index)) ?? null
  const newest = opened.length > 0 ? Math.max(...opened) : -1
  const canOpen = next !== null && canOpenHint(next as HintIndex, attempted)
  const cost = next === null ? '' : hintCostCopy(next as HintIndex, { attempted, failedFirstTry })
  const costLine = canOpen ? cost.charAt(0).toUpperCase() + cost.slice(1) : 'Opens after your first try'
  const open = (index: HintIndex) => {
    onOpen(index)
    // The button goes with the last hint: focus goes to what it opened, not to the top of the page.
    if (index === available[available.length - 1]) requestAnimationFrame(() => lastRef.current?.focus())
  }
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="text-small text-fg-3">
        Hints
      </h3>
      <ul aria-live="polite" aria-relevant="additions" className="mt-1.5 border-t border-border">
        {available.map((index) =>
          opened.includes(index) ? (
            <OpenedHint
              key={index}
              buttonRef={index === available[available.length - 1] ? lastRef : undefined}
              title={HINTS[index].title}
              text={hints[index]}
              expanded={toggled[index] ?? index === newest}
              onToggle={() => setToggled((current) => ({ ...current, [index]: !(current[index] ?? index === newest) }))}
            />
          ) : index === next ? (
            // One key for the next hint's row, so focus stays on the button while the hints go by.
            <li key="next" className="flex flex-wrap items-center gap-x-3.5 gap-y-1 border-b border-border py-2.5">
              <Button variant="secondary" disabled={!canOpen} aria-describedby={costLine ? costId : undefined} className="pointer-coarse:min-h-11" onClick={() => open(index as HintIndex)}>
                {HINTS[index].action}
              </Button>
              {costLine ? (
                <span id={costId} className="text-small text-fg-2">
                  {costLine}
                </span>
              ) : null}
            </li>
          ) : (
            <li key={index} className="flex min-h-11 items-center border-b border-border text-body text-fg-3">
              {HINTS[index].title}
            </li>
          )
        )}
      </ul>
    </section>
  )
}

/** An opened hint: its name, and what it gave. The newest is open; earlier ones fold, so a few hints do not stack into a wall. */
function OpenedHint({
  title,
  text,
  expanded,
  onToggle,
  buttonRef,
}: {
  title: string
  text: string
  expanded: boolean
  onToggle: () => void
  buttonRef?: React.Ref<HTMLButtonElement>
}) {
  const bodyId = React.useId()
  return (
    <li className="border-b border-border">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={onToggle}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-chip text-left text-body font-medium text-fg"
      >
        {title}
        <CaretDown aria-hidden="true" className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-180', expanded && 'rotate-180')} />
      </button>
      <div id={bodyId} hidden={!expanded} className="pb-3.5">
        <LazyMarkdown variant="compact" className="text-body! text-fg-2!">
          {text}
        </LazyMarkdown>
      </div>
    </li>
  )
}
