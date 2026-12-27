import * as React from 'react'
import { CheckCircle, WarningCircle } from '@phosphor-icons/react/dist/ssr'

/** The marks of a note: green for what is right, amber for what is not yet. A miss is never red. */
export const NOTE_MARK = {
  right: <CheckCircle aria-hidden="true" weight="fill" className="size-4 text-accent" />,
  notYet: <WarningCircle aria-hidden="true" weight="fill" className="size-4 text-warning" />,
} as const

/** One note in the margin: a mark, a title and what it says. No box: the rule beside it already says whose words these are. */
export function Note({
  title,
  mark,
  heading: Heading = 'h3',
  className,
  children,
}: {
  title: React.ReactNode
  mark?: keyof typeof NOTE_MARK
  heading?: 'h2' | 'h3' | 'h4' | 'p'
  className?: string
  children?: React.ReactNode
}) {
  return (
    <div className={className}>
      <Heading className="flex items-start gap-2 text-body-strong text-fg">
        {mark ? <span className="mt-[3px] inline-flex shrink-0">{NOTE_MARK[mark]}</span> : null}
        <span className="min-w-0">{title}</span>
      </Heading>
      {children ? <div className="mt-1 text-small leading-[22px] text-fg-2">{children}</div> : null}
    </div>
  )
}
