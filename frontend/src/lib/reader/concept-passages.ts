/**
 * Which passages of the reader hold a concept's claims (spec 18.5): the reader opened for an idea marks them "Focus here"
 * and scrolls to the first. Server only.
 */

import { prisma } from '@/lib/db/prisma'
import { ownedTopic } from '@/server/owned'
import { placeUnit, type PlaceUnit } from '@/lib/topics/sources'
import { loadTopicChunkRefs, resolveMergedChunks } from './load-reader'

/** `chunkId` is the passage the reader shows; null when only the page is known, so nothing there can be marked or opened at. */
export type ConceptPassage = { page: number | null; unit: PlaceUnit; chunkId: string | null }

/**
 * Where to send a student back to read about each of these concepts (all the topic's active ones when none are given): the
 * first claim on a passage the topic's reader shows, or else the page of its first claim that still stands. The one lookup
 * behind every re-read link. A claim keeps its chunk's id when a file is read again and the chunks are written anew: one on a
 * chunk that is gone says nothing, and a concept with no other is left out.
 */
export async function conceptPassages(userId: string, topicId: string, conceptIds?: string[]): Promise<Map<string, ConceptPassage>> {
  const out = new Map<string, ConceptPassage>()
  const topic = conceptIds?.length === 0 ? null : await ownedTopic(userId, topicId)
  if (!topic) return out
  const refs = await loadTopicChunkRefs(topic)
  const shown = new Set(refs.map((ref) => ref.id))
  const claims = await prisma.conceptClaim.findMany({
    where: { concept: { topicId, status: 'active' }, ...(conceptIds ? { conceptId: { in: conceptIds } } : {}) },
    orderBy: [{ conceptId: 'asc' }, { orderIndex: 'asc' }],
    select: { conceptId: true, chunkId: true, pageStart: true, material: { select: { filename: true } } },
  })
  for (const { conceptId, chunkId, pageStart, material } of claims) {
    if (chunkId && shown.has(chunkId) && !out.has(conceptId)) out.set(conceptId, { page: pageStart, unit: placeUnit(material.filename), chunkId })
  }
  // A chunk that only repeats the end of the one before it is on the page inside that one.
  const merged = await resolveMergedChunks(refs, [...out.values()].flatMap((passage) => passage.chunkId ?? []))
  for (const passage of out.values()) passage.chunkId = merged.get(passage.chunkId!) ?? passage.chunkId

  const paged = claims.filter((claim) => !out.has(claim.conceptId) && claim.pageStart !== null)
  const unshown = paged.flatMap((claim) => claim.chunkId ?? [])
  const standing = new Set(unshown.length === 0 ? [] : (await prisma.materialChunk.findMany({ where: { id: { in: unshown } }, select: { id: true } })).map((chunk) => chunk.id))
  for (const { conceptId, chunkId, pageStart, material } of paged) {
    if ((chunkId === null || standing.has(chunkId)) && !out.has(conceptId)) out.set(conceptId, { page: pageStart, unit: placeUnit(material.filename), chunkId: null })
  }
  return out
}

/**
 * The ids of the passages the reader shows that hold a claim of this concept, in reading order, once each. A claim on a
 * chunk that is only the repeated tail of the one before it is on that one (the reader and the warm-up marks agree). The
 * concept must be an active concept of this topic, and the topic the student's; otherwise none.
 */
export async function conceptPassageIds(userId: string, topicId: string, conceptId: string): Promise<string[]> {
  const topic = await ownedTopic(userId, topicId)
  if (!topic) return []
  const claims = await prisma.conceptClaim.findMany({
    where: { conceptId, concept: { topicId, status: 'active' }, chunkId: { not: null } },
    select: { chunkId: true },
  })
  if (claims.length === 0) return []
  const refs = await loadTopicChunkRefs(topic)
  const merged = await resolveMergedChunks(refs, claims.flatMap((claim) => (claim.chunkId ? [claim.chunkId] : [])))
  const wanted = new Set(claims.flatMap((claim) => (claim.chunkId ? [merged.get(claim.chunkId) ?? claim.chunkId] : [])))
  return refs.filter((ref) => wanted.has(ref.id)).map((ref) => ref.id)
}
