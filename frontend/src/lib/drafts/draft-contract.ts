// What a draft is, shared by the server store, the API route and the browser hook (spec §18.7).
// No database or React imports: this file is safe in both places. Every screen that keeps a draft loads it, so the payload
// checks are in draft-payloads.ts: zod is not part of those screens.

export const DRAFT_SURFACES = ['quiz', 'recall', 'reader_check', 'explainer_check', 'review', 'practice', 'ask', 'worked_example', 'reader'] as const
export type DraftSurface = (typeof DRAFT_SURFACES)[number]

export const isDraftSurface = (value: unknown): value is DraftSurface =>
  typeof value === 'string' && (DRAFT_SURFACES as readonly string[]).includes(value)

/** The most a payload may take, as UTF-8 bytes of its JSON. */
export const MAX_DRAFT_BYTES = 16 * 1024
/** A draft lives this long after its last write. */
export const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000
/** A user may hold this many live drafts; a new one beyond it is refused (an edit to an existing one never is). */
export const MAX_DRAFTS_PER_USER = 500
/** Quiet time before the hook saves, and the longest a stream of edits waits. */
export const DRAFT_DEBOUNCE_MS = 800
export const DRAFT_MAX_WAIT_MS = 10_000

export function payloadBytes(payload: unknown): number {
  return new TextEncoder().encode(JSON.stringify(payload) ?? '').length
}

// ---- Keys (the `scopeKey` column) ----

const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/
export const INDEX = /^\d{1,4}$/

/** How many `:`-separated parts each surface's key has, and which of them are indexes. */
const KEY_SHAPE: Record<DraftSurface, { parts: number; indexes: number[]; topicAt?: number }> = {
  quiz: { parts: 2, indexes: [], topicAt: 0 }, // <topicId>:<quizSetId>
  recall: { parts: 2, indexes: [], topicAt: 0 }, // <topicId>:<cardKey>
  reader_check: { parts: 1, indexes: [] }, // <claimId>
  explainer_check: { parts: 2, indexes: [], topicAt: 0 }, // <topicId>:<blockId>
  review: { parts: 2, indexes: [1] }, // <sessionId>:<index>
  practice: { parts: 3, indexes: [2] }, // <contentId>:<problemId>:<stepIndex>
  ask: { parts: 2, indexes: [] }, // <courseId>:<threadId, or "new" (or "new-<topicId>" in a topic's sheet) before the first message>
  worked_example: { parts: 2, indexes: [], topicAt: 0 }, // <topicId>:examples (every example of the topic in one draft)
  reader: { parts: 1, indexes: [], topicAt: 0 }, // <topicId> (where the student is in the reading)
}

/** The key's parts when it has this surface's shape, else null. */
export function parseDraftKey(surface: DraftSurface, key: string): string[] | null {
  if (key.length > 300) return null
  const shape = KEY_SHAPE[surface]
  const parts = key.split(':')
  if (parts.length !== shape.parts) return null
  for (const [i, part] of parts.entries()) {
    if (!(shape.indexes.includes(i) ? INDEX : SEGMENT).test(part)) return null
  }
  return parts
}

/** The topic a key names, for the surfaces whose key starts with one; null for the others. */
export function topicOfKey(surface: DraftSurface, key: string): string | null {
  const at = KEY_SHAPE[surface].topicAt
  const parts = parseDraftKey(surface, key)
  return at === undefined || !parts ? null : parts[at]
}

/** The quiz set a `quiz` key names. */
export function quizSetOfKey(key: string): string | null {
  return parseDraftKey('quiz', key)?.[1] ?? null
}

/** Whether the surface's key starts with a topic id, which the request must then carry as `topicId`. */
export const surfaceNamesTopic = (surface: DraftSurface) => KEY_SHAPE[surface].topicAt !== undefined

// ---- Wire shapes ----

/** A stored draft as the API sends it (dates as ISO strings). */
export type DraftWire<T = unknown> = { payload: T; version: number; updatedAt: string; expiresAt: string }

/** A short stable hash (FNV-1a), to tell texts apart, not to protect them. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (const ch of text) {
    h ^= ch.codePointAt(0) as number
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}
