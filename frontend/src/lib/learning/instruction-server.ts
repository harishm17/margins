/**
 * The instruction-after-failure loop (spec 18.5), the database half: writing an instruction event, and the one answer to
 * "what do I show after a miss" that every surface uses (spec 18.3). Server only.
 */

import { asTitle } from '@/lib/format'
import { prisma } from '@/lib/db/prisma'
import { studentTimeZone } from './student-time-zone'
import type { InstructionKind } from './evidence-types'
import { newestAttempts, writtenGapConcepts } from './explainer-server'
import { recordEvidence } from './evidence'
import { instructionInput } from './instruction'
import { stateFromMemoryRow, type Db } from './mastery'
import { loadTopicLearningState, recallGapConcepts } from './next-activity-server'
import { reviewSessionHref } from './review-links'
import type { PlaceUnit } from '@/lib/topics/sources'
import { conceptPassages } from '@/lib/reader/concept-passages'
import { blockedCode } from '@/lib/ai/status'
import { getAiStatus } from '@/server/ai-status'

/** Where a surface shows the help: the practice step shows an easier problem; the others a worked example. */
export type HelpSurface = 'practice' | 'recall' | 'quiz' | 'review' | 'drill' | 'voice' | 'map' | 'warmup' | 'exam'

export type HelpAfterMiss = {
  /**
   * One per concept with somewhere to read (`conceptPassages`): a link that opens the reader at the passage (and records a
   * `pointer` instruction event), or, with no `chunkId`, names the page and opens the reader.
   */
  pointers: { conceptId: string; conceptName: string; page: number | null; unit: PlaceUnit; chunkId: string | null; href: string }[]
  /** The gap explainer covering these concepts, when one exists or can be made. */
  explainer: { href: string; ready: boolean } | null
  /** Only for a concept in band 0, or one that has failed twice in a row. */
  easierStep: { kind: 'examples' | 'easier_problem' | 'prerequisite'; href: string; label: string } | null
}

const topicBase = (projectId: string, topicId: string) => `/courses/${projectId}/topics/${topicId}`

/**
 * Where to read about each of these concepts of one course, in the order given (`conceptPassages`). An idea with nothing
 * left to read (its file was deleted, or read again) is skipped, not pointed at nothing.
 */
export async function conceptPointers(userId: string, projectId: string, concepts: { id: string; name: string; topicId: string }[]): Promise<HelpAfterMiss['pointers']> {
  const passages = await conceptPassages(userId, [...new Set(concepts.map((concept) => concept.topicId))], concepts.map((concept) => concept.id))
  return concepts.flatMap((concept) => {
    const passage = passages.get(concept.id)
    if (!passage) return []
    const reader = `${topicBase(projectId, concept.topicId)}?view=read`
    const href = passage.chunkId ? `${reader}&focus=${encodeURIComponent(concept.id)}#chunk-${passage.chunkId}` : reader
    return [{ conceptId: concept.id, conceptName: concept.name, ...passage, href }]
  })
}

/**
 * What every surface shows after an "I don't know" or a failed first try (spec 18.3). Pointers come from stored claims, so
 * they work with the AI down. The pointer links need no model; opening one records the instruction (the opened page posts
 * `POST /api/topics/[topicId]/instruction` once it is on screen, features/topic/instruction-seen.tsx).
 *
 * `db` serves the reads of this function; the learning state behind the easier step is read from the shared client.
 */
export async function helpAfterMiss(
  db: Db | typeof prisma,
  input: { userId: string; topicId: string; conceptIds: string[]; surface: HelpSurface }
): Promise<HelpAfterMiss> {
  const empty: HelpAfterMiss = { pointers: [], explainer: null, easierStep: null }
  const topic = await db.topic.findFirst({ where: { id: input.topicId, project: { userId: input.userId } }, select: { id: true, projectId: true } })
  if (!topic) return empty
  const ids = [...new Set(input.conceptIds)]
  const concepts = await db.concept.findMany({
    where: { id: { in: ids }, projectId: topic.projectId, status: 'active' },
    select: { id: true, name: true, topicId: true },
  })
  const byId = new Map(concepts.map((c) => [c.id, c]))
  const known = ids.filter((id) => byId.has(id))
  if (known.length === 0) return empty

  const pointers = await conceptPointers(input.userId, topic.projectId, known.map((id) => byId.get(id)!))

  // The explainer: written for one of these concepts (ready), or a recall left a gap on one (it can be written).
  const attempts = await newestAttempts(input.userId, input.topicId)
  const wanted = new Set(known)
  const written = attempts.flatMap((attempt) => writtenGapConcepts(attempt.explainer)).find((id) => wanted.has(id))
  const gap = attempts.flatMap((attempt) => recallGapConcepts(attempt.result)).find((id) => wanted.has(id))
  const covered = written ?? gap
  const explainer = covered ? { href: `${topicBase(topic.projectId, input.topicId)}?view=explainer&focus=${encodeURIComponent(covered)}`, ready: written !== undefined } : null

  // The easier step: only for a concept in band 0 or one that failed twice in a row.
  const state = await loadTopicLearningState({ userId: input.userId, topicId: input.topicId, timeZone: await studentTimeZone() })
  const needy = state.concepts
    .filter((c) => wanted.has(c.id) && (c.band === 0 || c.consecutiveFails >= 2))
    .sort((a, b) => a.mastery - b.mastery)[0]
  let easierStep: HelpAfterMiss['easierStep'] = null
  if (needy) {
    const drillable = needy.prerequisiteWeak && (needy.prerequisiteDrillOnHand || !blockedCode(await getAiStatus(input.userId)))
    const prerequisiteId = drillable ? (needy.weakestPrerequisiteId ?? needy.prerequisiteIds[0]) : null
    if (prerequisiteId) {
      const prerequisite = await db.concept.findFirst({ where: { id: prerequisiteId, projectId: topic.projectId }, select: { name: true } })
      easierStep = {
        kind: 'prerequisite',
        href: reviewSessionHref(topic.projectId, { conceptId: prerequisiteId, forConceptId: needy.id }),
        label: prerequisite?.name ? `Practice ${asTitle(prerequisite.name)} first` : 'Practice what it builds on first',
      }
    } else if (input.surface === 'practice') {
      easierStep = { kind: 'easier_problem', href: `${topicBase(topic.projectId, input.topicId)}?view=practice`, label: 'Try an easier problem' }
    } else if (state.exampleConceptIds === null || state.exampleConceptIds.includes(needy.id)) {
      // With examples written and none on this idea there is none to offer: the pointers above lead to its pages. With none
      // to read yet, the link opens the page that writes them, and says so.
      easierStep = {
        kind: 'examples',
        href: `${topicBase(topic.projectId, input.topicId)}?view=examples&focus=${encodeURIComponent(needy.id)}&fade=full`,
        label: state.exampleConceptIds === null ? 'Have a worked example written first' : 'See one worked through first',
      }
    }
  }
  return { pointers, explainer, easierStep }
}

export type RecordInstructionResult = { status: 'recorded' } | { status: 'present' } | { status: 'invalid' }

/**
 * Writes an instruction event on these concepts (spec 18.5), idempotent per (user, item key, local day, latest fail of the
 * concepts that day): the same instruction shown twice in a day is one event, unless one of them failed in between. The concepts must be active concepts of the student's own course; those
 * that are not are dropped, and with none left nothing is written. The item key is `instruction:<kind>:<ref>`.
 */
export async function recordInstruction(
  db: Db | typeof prisma,
  input: { userId: string; topicId: string; kind: InstructionKind; conceptIds: string[]; ref: string; timeZone?: string; at?: Date }
): Promise<RecordInstructionResult> {
  const topic = await db.topic.findFirst({ where: { id: input.topicId, project: { userId: input.userId } }, select: { id: true, projectId: true } })
  if (!topic) return { status: 'invalid' }
  const concepts = await db.concept.findMany({
    where: { id: { in: [...new Set(input.conceptIds)] }, projectId: topic.projectId, status: 'active' },
    select: { id: true },
  })
  if (concepts.length === 0) return { status: 'invalid' }
  const timeZone = input.timeZone ?? (await studentTimeZone())
  const at = input.at ?? new Date()
  const memories = await db.conceptMemory.findMany({ where: { userId: input.userId, conceptId: { in: concepts.map((c) => c.id) } } })
  const fails = memories.flatMap((memory) => stateFromMemoryRow(memory).lastFailAt ?? []).filter((fail) => fail <= at)
  const event = instructionInput(input.kind, {
    userId: input.userId,
    projectId: topic.projectId,
    topicId: topic.id,
    conceptIds: concepts.map((c) => c.id),
    ref: input.ref,
    at,
    timeZone,
    lastFailAt: fails.sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
  })
  const present = await db.evidenceEvent.count({ where: { userId: input.userId, itemKey: event.itemKey, sessionKey: event.sessionKey } })
  if (present > 0) return { status: 'present' }
  // The lock inside recordEvidence makes two of these at once write once.
  await recordEvidence([event], { timeZone, userId: input.userId, skipIfPresent: true })
  return { status: 'recorded' }
}
