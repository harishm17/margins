import * as React from 'react'
import { CaretRight } from '@phosphor-icons/react/dist/ssr'

/**
 * The extras of the Review page (quick practice and voice practice, and with nothing due the weak ideas, the schedule and the
 * progress figures too), behind one closed disclosure. What is due comes first; going on is the student's choice.
 */
export function KeepStudying({ children }: { children: React.ReactNode }) {
  return (
    <details className="group" data-testid="keep-studying">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 border-y border-border text-body-strong text-fg hover:underline [&::-webkit-details-marker]:hidden">
        <CaretRight aria-hidden="true" className="size-4 text-fg-3 transition-transform duration-180 group-open:rotate-90" />
        Keep studying (optional)
      </summary>
      <div className="mt-6 flex flex-col gap-10">{children}</div>
    </details>
  )
}
