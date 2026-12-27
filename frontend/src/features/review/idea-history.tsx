import type { PastResult, PastSitting } from '@/lib/learning/idea-history'
import { formatDate } from '@/lib/format'
import { cn } from '@/lib/utils'

const WORDS: Record<PastResult, string> = { own: 'On your own', help: 'With help', missed: 'Missed' }
const MARKS: Record<PastResult, string> = {
  own: 'border-accent bg-accent',
  help: 'border-accent bg-[linear-gradient(90deg,var(--accent)_50%,var(--canvas)_50%)]',
  missed: 'border-warning bg-canvas',
}

/** How the student did on this idea the last few times, up to today's question. Each mark has its word, and a shape of its own as well as a colour. */
export function IdeaHistory({ past, idea }: { past: PastSitting[]; idea?: string }) {
  if (past.length === 0) return null
  return (
    <ol
      aria-label={idea ? `Your last answers on ${idea}` : 'Your last answers on this idea'}
      className="mb-6 flex text-small leading-[18px] text-fg-2 max-sm:mb-5"
      data-testid="idea-history"
    >
      {past.map((sitting) => (
        <li
          key={sitting.at}
          className="relative w-28 pr-2 before:absolute before:left-3.5 before:right-0 before:top-1.5 before:h-px before:bg-border-strong before:content-[''] max-sm:w-1/4"
        >
          <span aria-hidden="true" className={cn('mb-1.5 block size-3.5 rounded-full border-2', MARKS[sitting.result])} />
          <span className="block">{formatDate(sitting.at)}</span>
          {WORDS[sitting.result]}
        </li>
      ))}
      <li className="font-medium text-fg">
        <span aria-hidden="true" className="mb-1.5 block size-3.5 rounded-full border-2 border-dashed border-border-strong" />
        Today
      </li>
    </ol>
  )
}
