'use client'

import * as React from 'react'
import Link from 'next/link'
import { WarningCircle } from '@phosphor-icons/react/dist/ssr'
import { StatusGuide } from '@/components/learning/status-guide'
import { MasteryIndicator } from '@/components/ui/mastery-indicator'
import { MathText } from '@/components/ui/math-text'
import { DueLabel } from '@/components/ui/relative-time'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StateIcon } from '@/features/map/state-icon'
import { formatScore } from '@/lib/format'
import type { ConceptLabel } from '@/lib/learning/concept-mastery'
import { fadeNote } from '@/lib/learning/consequence'
import { PROGRESS_MEASURE } from '@/lib/learning/progress-words'
import { LABEL_TEXT } from '@/lib/map/copy'
import { mapHref } from '@/lib/map/params'
import type { TopicStructure } from '@/server/queries/topic'
import { TopicStructureBlock, unitLabel } from './topic-structure'

/** `label` is the map's word for the idea; `wrongIdea` says a wrong idea is on record for it (the map's panel shows it too). */
export type TopicConceptChip = { id: string; name: string; label: ConceptLabel; wrongIdea: boolean }

export type TopicAboutProps = {
  courseId: string
  topicId: string
  description: string | null
  mastery: number | null
  /** A step of the path is done (or a quiz taken): a topic with no mastery yet reads "In progress", not "Not started". */
  started: boolean
  /** Mastery as earned, before it faded for a late review. */
  earnedMastery: number | null
  dueAt: string | null
  /** Days until the review is due, from the server's clock; zero or less means due now. */
  daysUntilDue: number | null
  /** "Next review Thu", worded on the server in the student's own time zone (the one the plan and the review page use). */
  nextReviewText: string | null
  bestQuiz: number | null
  /** Unit, objectives, prerequisites, time and sources. */
  structure: TopicStructure
  /** The topic's concepts and their state. */
  concepts: TopicConceptChip[]
}

const link = 'rounded-chip underline decoration-border-strong decoration-1 underline-offset-[3px] hover:text-fg pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center'

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border py-2">
      <dt className="text-fg-2">{label}</dt>
      <dd className="text-right text-fg tabular">{children}</dd>
    </div>
  )
}

/**
 * Where the student stands on a topic and what it covers, opened from the topic's menu: progress, best quiz, next review,
 * its ideas and their state, objectives, sources and what the words mean. None of it is needed to do the step on screen.
 */
export function TopicAbout({
  name,
  courseId,
  topicId,
  description,
  mastery,
  started,
  earnedMastery,
  dueAt,
  daysUntilDue,
  nextReviewText,
  bestQuiz,
  structure,
  concepts,
  open,
  onOpenChange,
}: TopicAboutProps & { name: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  // Why the ring is lower than the last score: mastery fades while a review is late.
  const fade = daysUntilDue !== null && daysUntilDue < 0 ? fadeNote({ earned: earnedMastery, shown: mastery, daysLate: Math.floor(-daysUntilDue) }) : null
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* It is something to read: focus starts on the sheet itself, not on its first link. */}
      <SheetContent
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        <SheetHeader>
          <SheetTitle>{name}</SheetTitle>
          <SheetDescription>{description ? <MathText>{description}</MathText> : 'Where you stand on this topic and what it covers.'}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-small text-fg-2">
          <dl>
            <Fact label={PROGRESS_MEASURE.topic}>
              <MasteryIndicator mastery={mastery} showPercent emptyLabel={started ? 'In progress' : undefined} className="text-small" />
            </Fact>
            {bestQuiz !== null ? <Fact label="Best quiz">{formatScore(bestQuiz)}</Fact> : null}
            {dueAt && daysUntilDue !== null ? (
              <Fact label="Review">{daysUntilDue <= 0 ? <DueLabel dueAt={dueAt} /> : nextReviewText}</Fact>
            ) : null}
            {structure.estimatedMinutes ? <Fact label="Time">About {structure.estimatedMinutes} min</Fact> : null}
            {structure.unit ? (
              <Fact label="Part of">
                <Link href={`/courses/${courseId}/topics`} className={link}>
                  {unitLabel(structure.unit)}
                </Link>
              </Fact>
            ) : null}
          </dl>
          {fade ? <p className="mt-2">{fade}</p> : null}
          <StatusGuide parts={['topic', 'steps', 'quiz']} id="topic-status-guide" className="mt-2" />
          {concepts.length > 0 ? (
            <section aria-label="Ideas in this topic" className="mt-6">
              <h3 className="text-body-strong text-fg">Ideas in this topic</h3>
              <ul className="mt-1">
                {concepts.map((concept) => (
                  <li key={concept.id} className="flex items-baseline justify-between gap-4 border-b border-border py-2">
                    <span className="min-w-0 break-words text-fg">
                      <MathText>{concept.name}</MathText>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      {concept.wrongIdea ? <WarningCircle aria-hidden="true" weight="fill" className="size-3.5 text-warning" /> : <StateIcon label={concept.label} size={14} />}
                      {LABEL_TEXT[concept.label]}
                      {concept.wrongIdea ? ', wrong idea' : ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-2">
                <Link href={mapHref(courseId, { unitId: structure.unit?.id ?? null, topicId })} className={link}>
                  Show on the map
                </Link>
              </p>
            </section>
          ) : null}
          <TopicStructureBlock courseId={courseId} structure={structure} />
        </div>
      </SheetContent>
    </Sheet>
  )
}
