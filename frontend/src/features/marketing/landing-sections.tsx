import Link from 'next/link'
import { ArrowUpRight, CheckCircle, WarningCircle } from '@phosphor-icons/react/dist/ssr'
import { sheet } from '@/components/ui/margin-sheet'
import { touchInlineHit, touchStandaloneLink } from '@/components/ui/styles'
import { cn } from '@/lib/utils'
import { StartButton } from './auth-actions'
import { FAQ_ITEMS, LANDING, LINKS } from './content'

/** The landing page below its first screen. Each section has its page on the left and its margin on the right. */

const link = `${touchStandaloneLink} inline-flex items-center gap-1 rounded-chip text-body font-medium text-accent hover:underline`

function Part({
  id,
  headingId,
  heading,
  lede,
  margin,
  marginClass,
  className,
  children,
}: {
  id?: string
  headingId: string
  heading: string
  lede?: string
  margin: React.ReactNode
  /** How far the margin starts below the page beside it, so its first note stands level with the row it is about. */
  marginClass: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <section id={id} aria-labelledby={headingId} className={cn(sheet.landing.row, 'scroll-mt-4 pt-16 lg:pt-[88px]', className)}>
      <div className={sheet.landing.print}>
        <h2 id={headingId} data-section-heading tabIndex={-1} className="text-section text-fg">
          {heading}
        </h2>
        {lede ? <p className="mt-4 max-w-measure text-lede text-fg-2">{lede}</p> : null}
      </div>
      <div className={cn(sheet.landing.print, 'mt-6')}>{children}</div>
      <div className={cn(sheet.landing.margin, 'flex flex-col gap-6', marginClass)}>{margin}</div>
    </section>
  )
}

function Note({ heading, icon, className, children }: { heading: string; icon?: React.ReactNode; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('flex max-w-measure flex-col gap-1 text-body text-fg-2', className)}>
      <h3 className="flex items-center gap-2 font-semibold text-fg">
        {icon}
        {heading}
      </h3>
      {children}
    </div>
  )
}

/** A checked answer, as the recall step shows one. A sample: nothing in it is a control. */
export function WriteWhatYouRemember() {
  return (
    <Part
      id="how-it-works"
      headingId="write-heading"
      heading={LANDING.write.heading}
      lede={LANDING.write.lede}
      className="lg:pt-16"
      marginClass="max-lg:mt-4 lg:mt-[95px] lg:gap-3"
      margin={
        <>
          <Note
            heading="Which way does the edge go?"
            icon={<WarningCircle aria-hidden="true" weight="fill" className="size-[17px] shrink-0 text-warning" />}
            className="lg:order-1"
          >
            <p>Your pages say:</p>
            <p className="font-print text-print-note text-fg">
              &ldquo;A back edge (<i>u</i>, <i>v</i>) leads to an <strong className="font-bold">ancestor</strong> <i>v</i> that is still on the stack.&rdquo;
            </p>
            <p>Look again at p. 8</p>
          </Note>
          <Note heading="Two ideas covered" icon={<CheckCircle aria-hidden="true" weight="fill" className="size-[17px] shrink-0 text-accent" />}>
            <p>Classifying edges, and what a back edge proves.</p>
          </Note>
        </>
      }
    >
      <div className="border-t border-border-strong pt-[18px]">
        <p className="max-w-measure text-lede font-medium text-fg">What does a back edge tell you in a depth-first search?</p>
        <p className="mt-2.5 text-[20px] leading-9 text-ink lg:text-[27px] lg:leading-[54px]">
          You classify each edge when you explore it. A back edge goes to a <span className="mark-wrong">descendant</span>
          <span className="sr-only"> (marked not right)</span> of the vertex you are on. If the search finds one, the directed graph has a cycle.
        </p>
      </div>
    </Part>
  )
}

export function UpToTheExam() {
  const { heading, lede, rows, notes } = LANDING.days
  const last = rows.length - 1
  return (
    <Part
      headingId="days-heading"
      heading={heading}
      lede={lede}
      marginClass="lg:mt-[39px]"
      margin={notes.map((note) => (
        <Note key={note.heading} heading={note.heading}>
          <p>{note.text}</p>
        </Note>
      ))}
    >
      <ol className="tabular border-t border-border-strong">
        {rows.map(({ day, work, time }, index) => (
          <li
            key={day}
            className={cn(
              'grid grid-cols-[92px_minmax(0,1fr)_auto] gap-x-3 border-b border-border py-3 text-copy text-fg',
              'max-[359px]:grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[116px_minmax(0,1fr)_auto] sm:gap-x-5',
              index === last && 'font-semibold'
            )}
          >
            <span className={cn('max-[359px]:col-span-2', index === 0 ? 'font-semibold' : index === last ? '' : 'text-fg-2')}>{day}</span>
            <span className={time || index === last ? undefined : 'text-fg-2'}>{work}</span>
            {time ? <span className="text-small leading-[26px] text-fg-3">{time}</span> : null}
          </li>
        ))}
      </ol>
    </Part>
  )
}

export function YourFiles() {
  return (
    <Part
      id="trust"
      headingId="trust-heading"
      heading={LANDING.sources.heading}
      marginClass="lg:mt-[42px]"
      margin={
        <>
          <Note heading="How it is evaluated">
            <p>We test how well Margins finds the right pages and how good its writing is, and we publish the results with every error the tests found.</p>
            <Link href="/evaluation" className={`${link} self-start`}>
              Read the evaluation
            </Link>
          </Note>
          <Note heading="Open source">
            <p>The code is MIT licensed, so you can read it or run your own copy.</p>
            <a href={LINKS.github} target="_blank" rel="noopener noreferrer" className={`${link} self-start`}>
              View on GitHub <ArrowUpRight aria-hidden="true" className="size-3.5" />
            </a>
          </Note>
        </>
      }
    >
      <dl className="border-t border-border-strong text-copy">
        {LANDING.sources.facts.map(({ term, text }) => (
          <div key={term} className="grid gap-x-5 gap-y-0.5 border-b border-border py-4 sm:grid-cols-[180px_minmax(0,1fr)]">
            <dt className="font-semibold text-fg">{term}</dt>
            <dd className="flex max-w-measure flex-col gap-3 text-fg-2">
              {text.map((paragraph, index) => (
                <p key={paragraph}>
                  {paragraph}
                  {term === 'Privacy' && index === text.length - 1 ? (
                    <>
                      {' '}
                      <Link href="/privacy" className={`${touchInlineHit} whitespace-nowrap rounded-chip text-accent`}>
                        Privacy policy
                      </Link>
                    </>
                  ) : null}
                </p>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Part>
  )
}

/**
 * Plus when closed, minus when open: one icon whose vertical stroke folds away as the answer opens, instead of two
 * icons swapped. Drawn at Phosphor's regular weight so it matches the other icons.
 */
function OpenMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      className="size-5 shrink-0 text-fg-3"
    >
      <path d="M3.75 10h12.5" />
      <path
        d="M10 3.75v12.5"
        className="origin-center transition-transform duration-180 ease-enter [transform-box:fill-box] group-open:scale-y-0"
      />
    </svg>
  )
}

export function Questions() {
  return (
    <Part
      id="faq"
      headingId="faq-heading"
      heading="Questions"
      marginClass="lg:mt-[41px]"
      margin={
        <Note heading="To get started">
          <p>Bring your lecture notes, your exam date and any past exams you have.</p>
          <StartButton className="mt-3" />
        </Note>
      }
    >
      <div className="border-t border-border-strong">
        {FAQ_ITEMS.map((item, index) => (
          <details key={item.id} className="group border-b border-border" name="faq" open={index === 0}>
            <summary className="flex list-none items-center justify-between gap-6 rounded-chip py-4 text-copy font-medium text-fg marker:hidden [&::-webkit-details-marker]:hidden">
              {item.question}
              <OpenMark />
            </summary>
            <div className="flex max-w-measure flex-col gap-3 pb-6 text-copy text-fg-2">
              {item.answer.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </div>
          </details>
        ))}
      </div>
    </Part>
  )
}
