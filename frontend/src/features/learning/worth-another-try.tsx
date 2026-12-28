import Link from 'next/link'
import { CaretRight } from '@phosphor-icons/react/dist/ssr'
import { MathText } from '@/components/ui/math-text'
import { FOCUS_REASONS } from '@/features/review/progress-copy'
import { reviewSessionHref } from '@/lib/learning/review-links'
import type { Progress } from '@/server/queries/progress'

/** Why each idea is here. A fading one says so once: the ones after it only name where they live. */
function weakLines(focus: Progress['focus']): { lead: string; mixUp: string | null }[] {
  const firstFading = focus.findIndex((idea) => idea.reason === 'fading')
  return focus.map((idea, index) => {
    if (idea.reason === 'misconception' && idea.misconception) return { lead: 'Your last miss pointed to a mix-up:', mixUp: idea.misconception }
    if (idea.reason === 'fading') return { lead: index === firstFading ? 'Of what you have learned, this is the idea most likely to slip next.' : idea.topicName, mixUp: null }
    return { lead: FOCUS_REASONS[idea.reason], mixUp: null }
  })
}

/**
 * Up to three weak ideas, each a row that opens a drill on it. The same list on Today and on the Review page. With none it holds its
 * place in the margin of a wide screen; where the margin is under the work, an empty list would only push the rest of the page down.
 */
export function WorthAnotherTry({ courseId, focus }: { courseId: string; focus: Progress['focus'] }) {
  const lines = weakLines(focus)
  return (
    <section aria-labelledby="weak-heading" className={focus.length === 0 ? 'max-[1179px]:hidden' : undefined}>
      <h2 id="weak-heading" className="text-heading text-fg">
        Worth another try
      </h2>
      {focus.length === 0 ? (
        <p className="mt-4 text-body text-fg-2">Nothing yet. Ideas you miss will show up here.</p>
      ) : (
        <ul className="mt-4">
          {focus.map((idea, index) => (
            <li key={idea.conceptId} className="relative border-border py-4 first:pt-0 not-first:border-t">
              {/* The link covers the row, so the reason is part of the target without being part of its name. */}
              <Link
                data-inline-hit
                href={reviewSessionHref(courseId, { conceptId: idea.conceptId })}
                className="flex items-start justify-between gap-3 text-subheading text-fg underline-offset-[3px] after:absolute after:inset-0 hover:underline"
              >
                <span className="min-w-0 break-words">{idea.name}</span>
                <CaretRight aria-hidden="true" className="mt-[3px] size-4 shrink-0 text-fg-3" />
              </Link>
              <p className="mt-1 text-body text-fg-2">{lines[index].lead}</p>
              {lines[index].mixUp ? <p className="mt-1 text-body text-fg"><MathText>{lines[index].mixUp}</MathText></p> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
