'use client'

import * as React from 'react'
import { ArrowSquareOut, CaretDown, FileText } from '@phosphor-icons/react/dist/ssr'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { cn } from '@/lib/utils'
import {
  isPdf,
  pageLabel,
  quoteForDisplay,
  sourceLabel,
  viewerUrl,
  type ChatSource,
} from '@/lib/chat/citations'

/** The cited text of a source in a dialog, for files that cannot open at a page. */
export function ExcerptDialog({
  source,
  open,
  onOpenChange,
}: {
  source: ChatSource
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{source.filename}</DialogTitle>
          <DialogDescription>{pageLabel(source) ?? source.section ?? 'Excerpt from your materials'}</DialogDescription>
        </DialogHeader>
        <blockquote className="border-l-2 border-border-strong pl-4">
          <LazyMarkdown variant="compact">{quoteForDisplay(source.citedText) || 'No excerpt was saved for this source.'}</LazyMarkdown>
        </blockquote>
      </DialogContent>
    </Dialog>
  )
}

/** "Open page" for PDFs, "View excerpt" for everything else. */
function SourceAction({ source, onExcerpt, className }: { source: ChatSource; onExcerpt: () => void; className?: string }) {
  if (isPdf(source.filename)) {
    return (
      <Button asChild variant="link" size="sm" className={cn('h-auto p-0 pointer-coarse:min-h-11', className)} icon={<ArrowSquareOut />}>
        <a href={viewerUrl(source)} target="_blank" rel="noopener noreferrer">
          Open page
        </a>
      </Button>
    )
  }
  return (
    <Button variant="link" size="sm" className={cn('h-auto p-0 pointer-coarse:min-h-11', className)} icon={<FileText />} onClick={onExcerpt}>
      View excerpt
    </Button>
  )
}

/** The small superscript number in an answer. Hover, focus or tap shows the quote. */
export function CitationPill({ source, marker }: { source: ChatSource | undefined; marker: number }) {
  const [open, setOpen] = React.useState(false)
  const [excerptOpen, setExcerptOpen] = React.useState(false)

  if (!source) {
    return <sup className="mx-0.5 font-mono text-[12px] text-fg-3">[{marker}]</sup>
  }
  const pages = pageLabel(source)

  return (
    <>
      <HoverCard open={open} onOpenChange={setOpen}>
        <HoverCardTrigger asChild>
          <button
            type="button"
            data-inline-hit=""
            aria-label={`Source ${marker}: ${sourceLabel(source)}`}
            onClick={() => setOpen(true)}
            className={cn(
              'relative -top-[0.35em] mx-[1px] inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-chip px-1 align-baseline',
              'bg-accent-soft font-mono text-[12px] font-medium leading-none text-accent-soft-fg',
              'transition-colors duration-120 hover:bg-accent hover:text-accent-fg',
              // A larger tap area on touch screens without growing the pill.
              'before:absolute before:-inset-2 pointer-coarse:before:-inset-3.5 before:content-[""]'
            )}
          >
            {marker}
          </button>
        </HoverCardTrigger>
        <HoverCardContent align="start">
          <p className="break-words text-body-strong text-fg">{source.filename}</p>
          <p className="text-caption text-fg-3">{pages ?? source.section ?? 'Your materials'}</p>
          {source.citedText ? (
            <blockquote className="mt-3 border-l-2 border-border-strong pl-3 text-small text-fg-2">
              {quoteForDisplay(source.citedText).replace(/\\#/g, '#')}
            </blockquote>
          ) : null}
          <div className="mt-3">
            <SourceAction
              source={source}
              onExcerpt={() => {
                setOpen(false)
                setExcerptOpen(true)
              }}
            />
          </div>
        </HoverCardContent>
      </HoverCard>
      <ExcerptDialog source={source} open={excerptOpen} onOpenChange={setExcerptOpen} />
    </>
  )
}

/**
 * The numbered sources under an answer. The citation pills in the text already name them, so the list stays closed behind one
 * "2 sources" control and opens on demand (a keyboard or screen-reader user reaches it as a button with its state).
 */
export function SourcesList({ sources }: { sources: readonly ChatSource[] }) {
  const [open, setOpen] = React.useState(false)
  const [excerpt, setExcerpt] = React.useState<ChatSource | null>(null)
  const listId = React.useId()
  if (sources.length === 0) return null

  const ordered = [...sources].sort((a, b) => a.marker - b.marker)

  return (
    <section aria-label="Sources" className="mt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-8 items-center gap-1 rounded-chip text-caption text-fg-3 hover:text-fg pointer-coarse:min-h-11"
      >
        {sources.length === 1 ? '1 source' : `${sources.length} sources`}
        <CaretDown className={cn('size-3.5 transition-transform duration-180', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open ? (
        <ol id={listId} className="mt-1.5 flex flex-col">
          {ordered.map((source) => (
            <li key={source.marker} className="flex min-h-8 items-center gap-2.5 py-1 text-small pointer-coarse:min-h-11">
              <span className="grid h-[18px] min-w-[18px] shrink-0 place-items-center rounded-chip bg-accent-soft px-1 font-mono text-[12px] font-medium text-accent-soft-fg">
                {source.marker}
              </span>
              {/* On a phone the file name and place may take two lines, so a long location is not cut after a few words. */}
              <span className="min-w-0 flex-1 text-fg-2 wrap-anywhere" title={sourceLabel(source)}>
                {sourceLabel(source)}
              </span>
              <SourceAction source={source} onExcerpt={() => setExcerpt(source)} className="shrink-0 text-small" />
            </li>
          ))}
        </ol>
      ) : null}
      {excerpt ? (
        <ExcerptDialog source={excerpt} open onOpenChange={(open) => (open ? undefined : setExcerpt(null))} />
      ) : null}
    </section>
  )
}
