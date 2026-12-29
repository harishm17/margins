import type { SampleCredit } from '@/lib/sample-course/bundle'

const isWebUrl = (value: string | undefined): value is string => !!value && /^https?:\/\//i.test(value)

function ExternalLink({ href, children }: { href: string | undefined; children: React.ReactNode }) {
  if (!isWebUrl(href)) return <>{children}</>
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-fg-2">
      {children}
    </a>
  )
}

/**
 * Who made the material of a sample course and under what licence. Shown where the course's files are listed and on its
 * overview; the licence asks for it, and a student should know the files are not their own.
 */
export function SampleCreditNote({ credit }: { credit: SampleCredit }) {
  const authors = credit.authors.length > 0 ? ` by ${credit.authors.join(', ')}` : ''
  return (
    <p className="max-w-measure text-caption font-normal text-fg-3" data-testid="sample-credit">
      Sample course. Material from <ExternalLink href={credit.sourceUrl}>{credit.title}</ExternalLink>
      {authors}, <ExternalLink href={credit.licenceUrl}>{credit.licence}</ExternalLink>. {credit.changes}
    </p>
  )
}
