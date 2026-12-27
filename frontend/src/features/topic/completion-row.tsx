'use client'

import Link from 'next/link'
import { Check, CheckCircle } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'

/**
 * The row after notes or examples: the "mark" button, or, once marked, that it is done and the button to the next view.
 */
export function CompletionRow({
  completed,
  saving,
  markLabel,
  doneText,
  nextHref,
  nextLabel,
  onMark,
}: {
  completed: boolean
  saving: boolean
  markLabel: string
  doneText: string
  nextHref: string
  nextLabel: string
  onMark: () => void
}) {
  return (
    <div className="mt-12 border-t border-border pt-6">
      {completed ? (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p role="status" className="flex items-center gap-2 text-body text-fg-2">
            <CheckCircle aria-hidden="true" weight="fill" className="size-5 shrink-0 text-accent" />
            {doneText}
          </p>
          <Button asChild variant="primary" className="max-sm:w-full">
            <Link href={nextHref} scroll={false}>
              {nextLabel}
            </Link>
          </Button>
        </div>
      ) : (
        <Button variant="primary" icon={<Check />} loading={saving} onClick={onMark}>
          {markLabel}
        </Button>
      )}
    </div>
  )
}
