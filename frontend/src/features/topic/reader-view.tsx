'use client'

import * as React from 'react'
import { ArrowSquareOut, CaretDown, Crosshair, NotePencil, X } from '@phosphor-icons/react/dist/ssr'
import { SourceIcon } from '@/components/learning/source-link'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { LazyMarkdown } from '@/components/ui/lazy-markdown'
import { sheet, topicSheet } from '@/components/ui/margin-sheet'
import { MathText } from '@/components/ui/math-text'
import { InlineAlert } from '@/components/ui/inline-alert'
import { apiFetch } from '@/lib/api/client'
import { viewerUrl } from '@/lib/chat/citations'
import { formatPages, placeUnit } from '@/lib/topics/sources'
import { cn } from '@/lib/utils'
import { jumpTo } from '@/lib/hooks/use-focus'
import { figureBaseFor } from '@/lib/markdown/figure-base'
import { nestHeadings } from '@/lib/reader/passage-text'
import type { MarginNoteView, ReaderCheckView, ReaderData, ReaderFile, ReaderPassage } from '@/lib/reader/load-reader'
import type { DetachedNoteView } from '@/lib/reader/detached-notes'
import { DetachedNotes } from '@/features/notes/detached-notes'
import { CompletionRow } from './completion-row'
import { InstructionSeen } from './instruction-seen'
import { MarginPanel } from './reader-margin'
import { ReaderCheck } from './reader-check'
import { useMarkComplete } from './use-mark-complete'
import { useReadingPlace } from './use-reading-place'


type Props = {
  topicId: string
  reader: ReaderData
  /** The topic was read before ("I've read it" was pressed, or the notes were marked read). */
  completed: boolean
  nextHref: string
  nextLabel: string
  /** `?focus=<conceptId>`: the concept a pointer or the next activity opened the reader for (spec 18.3): its claim passages are marked and the reader opens at the first. */
  focusConceptId?: string | null
  /** The student closed the "About this reading" row before (on this or another device). */
  noteDismissed?: boolean
}

/**
 * The note beside the first file's name: what Focus here means (when the warm-up marked passages) and that text taken from a PDF can
 * lose its layout and maths (when there is one). It replaces two stacked notices, takes one close control, and the close is kept
 * on the student's account (`User.seenReaderNoteAt`), so it does not come back on another device. Each page keeps its own link to
 * the original, and each marked passage says "Focus here" itself, so nothing the row said is lost by closing it.
 */
function ReaderNote({ focusCount, hasPdf, onClose }: { focusCount: number; hasPdf: boolean; onClose: () => void }) {
  return (
    <section
      aria-label="About this reading"
      data-testid="reader-note"
      className="flex items-start gap-1 text-small leading-[22px] text-fg-2"
    >
      <p className="min-w-0 max-w-measure flex-1">
        {focusCount > 0 ? (
          <>
            <Crosshair aria-hidden="true" className="mr-1.5 inline size-4 align-[-3px] text-accent" />
            {focusCount === 1 ? 'One passage is' : `${focusCount} passages are`} marked Focus here, from your warm-up. You still read everything.{' '}
          </>
        ) : null}
        {hasPdf ? 'Text from a PDF can lose its layout and math. Each page links to the original.' : null}
      </p>
      <IconButton label="Close this note" icon={<X />} size="sm" variant="ghost" className="-mt-[5px] shrink-0 pointer-coarse:-mt-3 pointer-coarse:size-11" onClick={onClose} />
    </section>
  )
}

const passageDomId = (chunkId: string) => `passage-${chunkId}`

/** The passage a pointer's address names: `#chunk-<id>` (a pointer link, the next activity). */
const hashedChunk = () => (typeof window !== 'undefined' && window.location.hash.startsWith('#chunk-') ? window.location.hash.slice('#chunk-'.length) : null)

/**
 * The reader opened for an idea (spec 18.3, 18.5): asks which passages hold its claims, marks them "Focus here" (the
 * warm-up's marks) and opens at the one the address names, else the first. The markdown loads in pieces and moves the
 * page, so the reader is kept at the passage for a couple of seconds, until the student scrolls themselves.
 */
function useConceptFocus(topicId: string, conceptId: string | null | undefined, shown: ReadonlySet<string>): ReadonlySet<string> {
  const [found, setFound] = React.useState<{ conceptId: string; chunkIds: string[] } | null>(null)
  React.useEffect(() => {
    if (!conceptId) return
    let cancelled = false
    apiFetch<{ chunkIds: string[] }>(`/api/topics/${topicId}/reader-checks?conceptId=${encodeURIComponent(conceptId)}`)
      .then((body) => {
        if (!cancelled) setFound({ conceptId, chunkIds: body.chunkIds })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [topicId, conceptId])

  const ids = React.useMemo(() => (found && found.conceptId === conceptId ? found.chunkIds.filter((id) => shown.has(id)) : []), [found, conceptId, shown])
  const marked = React.useMemo(() => new Set(ids), [ids])
  const target = React.useMemo(() => {
    const named = hashedChunk()
    return named && shown.has(named) ? named : (ids[0] ?? null)
  }, [ids, shown])

  React.useEffect(() => {
    if (!target) return
    const element = document.getElementById(passageDomId(target))
    if (!element) return
    let moved = false
    const stop = () => {
      moved = true
    }
    const events = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
    for (const name of events) window.addEventListener(name, stop, { passive: true })
    const align = () => {
      if (moved) return
      element.scrollIntoView({ behavior: 'auto', block: 'start' })
    }
    align()
    const observer = new MutationObserver(align)
    observer.observe(document.body, { childList: true, subtree: true })
    const timer = window.setTimeout(() => observer.disconnect(), 2500)
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
      for (const name of events) window.removeEventListener(name, stop)
    }
  }, [target])

  return marked
}

function originalHref(file: ReaderFile, page: number | null): string {
  return viewerUrl({ materialId: file.materialId, filename: file.filename, pageStart: page })
}

const LINK = 'inline-flex min-h-6 shrink-0 items-center gap-1 rounded-chip text-fg-2 underline decoration-border-strong underline-offset-[3px] hover:text-fg pointer-coarse:min-h-11'

/** The original at a page, or the whole file when the page is not known. */
function OriginalLink({ file, page }: { file: ReaderFile; page: number | null }) {
  return (
    <a href={originalHref(file, page)} target="_blank" rel="noopener noreferrer" className={LINK}>
      Open the original{page !== null ? ` at p. ${page}` : null}
      <ArrowSquareOut aria-hidden="true" className="size-3.5" />
      <span className="sr-only"> ({file.filename})</span>
    </a>
  )
}

/** Where a new page of the file starts. */
function PageDivider({ file, page }: { file: ReaderFile; page: number }) {
  return (
    <div className="mb-4 flex max-w-[660px] items-center gap-3 text-small text-fg-2">
      <span className="tabular shrink-0">{formatPages(page, null, placeUnit(file.filename))}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      {file.pdf ? <OriginalLink file={file} page={page} /> : null}
    </div>
  )
}

/** The line a file starts with: its name, the first page and the original. */
function FileLine({ file, page }: { file: ReaderFile; page: number | null }) {
  return (
    <div className="flex max-w-[660px] flex-wrap items-center gap-x-3 gap-y-1 border-b border-border pb-2.5 text-small text-fg-2">
      <h2 id={`file-${file.materialId}`} className="flex min-w-0 items-center gap-2 text-body-strong text-fg">
        <span aria-hidden="true" className="inline-flex shrink-0 text-fg-3 [&>svg]:size-4">
          <SourceIcon filename={file.filename} />
        </span>
        <span className="min-w-0 break-words">{file.filename}</span>
      </h2>
      {page !== null ? <span className="tabular">{formatPages(page, null, placeUnit(file.filename))}</span> : null}
      <span className="sm:ml-auto">
        <OriginalLink file={file} page={file.pdf ? page : null} />
      </span>
    </div>
  )
}

type PassageProps = {
  topicId: string
  file: ReaderFile
  passage: ReaderPassage
  /** The reader was opened for an idea whose claim is in this passage: it is marked like a warm-up focus. */
  focused: boolean
  number: number
  notes: MarginNoteView[]
  check: ReaderCheckView | null
  /** The first passage of a file opens with the file's line, and the reading's note stands beside it. */
  first: boolean
  aside?: React.ReactNode
  onAdd: (note: MarginNoteView) => void
  onRemove: (id: string) => void
}

/** One passage: its text (with Focus here when the warm-up says so), its margin, and the check that follows it. */
function Passage({ topicId, file, passage, focused, number, notes, check, first, aside, onAdd, onRemove }: PassageProps) {
  const [open, setOpen] = React.useState(false)
  const marginId = `margin-${passage.chunkId}`
  const name = `passage ${number}`
  const body = React.useMemo(() => nestHeadings(passage.text), [passage.text])
  const marked = passage.focus || focused
  return (
    <>
      {/* The note shares the file line's row and the top of the text, so neither pushes the other down. */}
      <div id={passageDomId(passage.chunkId)} className={cn('group/passage scroll-mt-6 outline-none', sheet.step.row, aside && 'lg:grid-rows-[auto_auto_1fr]')} data-passage="">
        {first ? (
          <div className={cn(sheet.step.print, 'mb-5')}>
            <FileLine file={file} page={passage.divider} />
          </div>
        ) : null}
        {aside ? <div className="min-w-0 max-lg:mb-5 max-lg:border-l max-lg:border-ink-line max-lg:pl-4 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:pb-5 lg:pl-7">{aside}</div> : null}
        <div className={cn(sheet.step.print, aside && 'lg:row-span-2 lg:row-start-2')}>
          {!first && passage.divider !== null ? <PageDivider file={file} page={passage.divider} /> : null}
          <div className={marked ? '-ml-3 border-l-2 border-accent pl-2.5 sm:-ml-4 sm:pl-3.5' : undefined} data-focus={marked ? '' : undefined}>
            {marked ? (
              <p className="mb-2 flex items-center gap-1.5 text-small font-medium text-accent">
                <Crosshair aria-hidden="true" className="size-4" />
                Focus here
              </p>
            ) : null}
            <LazyMarkdown variant="print" figureBase={figureBaseFor(file.materialId)}>
              {body}
            </LazyMarkdown>
          </div>
        </div>
        <div className={cn('in-margin min-w-0 max-lg:mt-2 lg:col-start-2 lg:pl-7', aside && 'lg:row-start-3')}>
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2 text-fg-2 lg:hidden"
            icon={<NotePencil />}
            aria-expanded={open}
            aria-controls={marginId}
            onClick={() => setOpen((current) => !current)}
          >
            {notes.length > 0 ? `Margin notes (${notes.length})` : 'Margin notes'}
          </Button>
          <div id={marginId} className={open ? 'max-lg:mt-2 max-lg:border-l max-lg:border-ink-line max-lg:pl-4' : 'hidden lg:block'}>
            <MarginPanel topicId={topicId} chunkId={passage.chunkId} passageName={name} notes={notes} toolsShown={number === 1} onAdd={onAdd} onRemove={onRemove} />
          </div>
        </div>
      </div>
      <div className={sheet.step.row}>
        <div className={sheet.step.print}>
          {check ? <ReaderCheck topicId={topicId} check={check} filename={file.filename} materialId={file.materialId} pdf={file.pdf} /> : <div className="h-8" aria-hidden="true" />}
        </div>
      </div>
    </>
  )
}

/**
 * The source reader (spec §5.2, D10): the student's own pages as text, in order, with a margin for notes and
 * "Explain this passage" beside each passage, "Quick check" checks after the sections that hold a claim,
 * and "Focus here" on the passages the warm-up says to look at. Nothing is hidden: the student reads it all.
 * Text taken from a PDF can lose layout and maths, so each page links to the original.
 */
/** "Notes from removed files": the topic's notes whose file was deleted, at the end of the topic, each with Delete. */
export function RemovedFileNotes({ topicId, notes }: { topicId: string; notes: DetachedNoteView[] }) {
  return (
    <DetachedNotes
      heading="Notes from removed files"
      description="The files these notes were written on are deleted. Your notes and the passages they sat on are kept."
      notes={notes}
      idPrefix="notes-from-removed-files"
      onDelete={async (id) => {
        await apiFetch(`/api/topics/${topicId}/margin-notes?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      }}
    />
  )
}

export function ReaderView({ topicId, reader, completed, nextHref, nextLabel, focusConceptId = null, noteDismissed = false }: Props) {
  const [notes, setNotes] = React.useState<MarginNoteView[]>(reader.notes)
  const [questionsOpen, setQuestionsOpen] = React.useState(false)
  const [noteClosed, setNoteClosed] = React.useState(noteDismissed)
  const closeNote = () => {
    setNoteClosed(true)
    // If saving fails the note comes back, so closing it never silently does nothing.
    apiFetch('/api/me/reader-note', { method: 'POST' }).catch(() => setNoteClosed(false))
  }
  const { completed: isCompleted, saved, saving, mark } = useMarkComplete(topicId, 'readAt', completed)
  const checks = React.useMemo(() => new Map(reader.checks.map((check) => [check.afterChunkId, check])), [reader.checks])
  const byChunk = React.useMemo(() => {
    const map = new Map<string, MarginNoteView[]>()
    for (const note of notes) map.set(note.chunkId, [...(map.get(note.chunkId) ?? []), note])
    return map
  }, [notes])
  const hasPdf = reader.files.some((file) => file.pdf)
  const noteShown = !noteClosed && (reader.focusCount > 0 || hasPdf)
  // Passages are numbered through all the files, for the names a screen reader hears on their buttons.
  const numbers = React.useMemo(() => new Map(reader.files.flatMap((file) => file.passages).map((passage, index) => [passage.chunkId, index + 1])), [reader.files])
  const questions = reader.focusQuestions
  const shown = React.useMemo(() => new Set(reader.files.flatMap((file) => file.passages.map((passage) => passage.chunkId))), [reader.files])
  const conceptFocus = useConceptFocus(topicId, focusConceptId, shown)
  // A visit that opened at one idea (a pointer after a miss) is not the reading itself: it leaves the place as it was.
  const chunkIds = React.useMemo(() => [...shown], [shown])
  const stoppedAt = useReadingPlace({ topicId, chunkIds, revision: reader.revision, domId: passageDomId, finished: isCompleted, saved, paused: !!focusConceptId })
  const [resumed, setResumed] = React.useState(false)
  const stop = stoppedAt && !resumed ? reader.files.flatMap((file) => file.passages.map((passage) => ({ file, passage }))).find(({ passage }) => passage.chunkId === stoppedAt) : undefined

  return (
    <div data-sheet="" className={topicSheet}>
      {/* Opened at a pointer: an instruction event (spec 18.5) once a passage on the idea is on the page, never without one. */}
      {focusConceptId && conceptFocus.size > 0 ? <InstructionSeen topicId={topicId} kind="pointer" conceptId={focusConceptId} /> : null}
      {stop ? (
        <div className={sheet.step.row}>
          <InlineAlert
            className={cn(sheet.step.print, 'mb-8')}
            tone="neutral"
            action={
              <Button
                size="sm"
                variant="secondary"
                className="pointer-coarse:min-h-11"
                onClick={() => {
                  setResumed(true)
                  jumpTo(passageDomId(stop.passage.chunkId))
                }}
              >
                Go on from there
              </Button>
            }
          >
            You stopped {stop.passage.pageStart !== null ? `at ${formatPages(stop.passage.pageStart, null, placeUnit(stop.file.filename))} of` : 'partway through'} {stop.file.filename}.
          </InlineAlert>
        </div>
      ) : null}
      {questions.length > 0 ? (
        <div className={sheet.step.row}>
          <section aria-labelledby="read-to-answer" className={cn(sheet.step.print, 'mb-10')}>
            <h2 id="read-to-answer" className="flex items-center justify-between gap-3 text-subheading text-fg">
              Read to answer
              {/* On a phone the questions fold, so the reading is the first thing under the note. */}
              <button
                type="button"
                aria-expanded={questionsOpen}
                aria-controls="read-to-answer-list"
                onClick={() => setQuestionsOpen((current) => !current)}
                className="-my-2 inline-flex min-h-11 items-center gap-1 rounded-chip text-small font-normal text-fg-2 hover:text-fg sm:hidden"
              >
                {questionsOpen ? 'Hide' : `Show ${questions.length}`}
                <CaretDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-180', questionsOpen && 'rotate-180')} />
              </button>
            </h2>
            <ol id="read-to-answer-list" className={cn('mt-2.5 flex list-decimal flex-col gap-2 pl-5 text-body text-fg marker:text-fg-3 max-sm:gap-0', !questionsOpen && 'max-sm:hidden')}>
              {questions.map((item) => (
                <li key={`${item.objectiveIndex}:${item.question}`} className="max-w-measure">
                  {item.chunkId ? (
                    <a
                      href={`#${passageDomId(item.chunkId)}`}
                      onClick={(event) => {
                        event.preventDefault()
                        jumpTo(passageDomId(item.chunkId as string))
                      }}
                      className="rounded-chip underline decoration-border-strong decoration-1 underline-offset-[3px] hover:decoration-fg-3 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                    >
                      <MathText>{item.question}</MathText>
                      <span className="sr-only"> (go to the passage)</span>
                    </a>
                  ) : (
                    <MathText>{item.question}</MathText>
                  )}
                </li>
              ))}
            </ol>
          </section>
        </div>
      ) : null}

      {reader.files.map((file, fileIndex) => (
        <section key={file.materialId} aria-labelledby={`file-${file.materialId}`} className={fileIndex > 0 ? 'mt-10' : undefined}>
          {file.passages.map((passage, index) => (
            <Passage
              key={passage.chunkId}
              topicId={topicId}
              file={file}
              passage={passage}
              focused={conceptFocus.has(passage.chunkId)}
              number={numbers.get(passage.chunkId) ?? 0}
              notes={byChunk.get(passage.chunkId) ?? []}
              check={checks.get(passage.chunkId) ?? null}
              first={index === 0}
              aside={fileIndex === 0 && index === 0 && noteShown ? <ReaderNote focusCount={reader.focusCount} hasPdf={hasPdf} onClose={closeNote} /> : undefined}
              onAdd={(note) => setNotes((current) => [...current, note])}
              onRemove={(id) => setNotes((current) => current.filter((note) => note.id !== id))}
            />
          ))}
        </section>
      ))}

      <div className={sheet.step.row}>
        <div className={cn(sheet.step.print, 'pb-16')}>
          <RemovedFileNotes topicId={topicId} notes={reader.detachedNotes} />
          <CompletionRow
            completed={isCompleted}
            saving={saving}
            markLabel="I've read it"
            doneText="You've read this topic."
            nextHref={nextHref}
            nextLabel={nextLabel}
            onMark={mark}
          />
        </div>
      </div>
    </div>
  )
}
