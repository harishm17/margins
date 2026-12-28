// The shape each surface's draft payload must have, and the check the server store runs before it saves one (spec §18.7).

import { z } from 'zod'
import { isConfidenceId } from '@/lib/learning/calibration'
import { LEGACY_IDK_MARKER } from '@/lib/learning/quiz-answers'
import { INDEX, MAX_DRAFT_BYTES, payloadBytes, type DraftSurface } from './draft-contract'

const text = (max: number) => z.string().max(max)
const confidence = z.number().min(0).max(1)
const confidenceLevel = z.string().refine(isConfidenceId)

const IDK_ANSWER = { answer: '', idk: true as const }
const quizAnswer = z.union([
  // A quiz started before confidence existed stored plain strings.
  text(4000).transform((answer) => (answer === LEGACY_IDK_MARKER ? IDK_ANSWER : { answer })),
  z
    .object({
      answer: text(4000),
      confidence: confidence.optional(),
      confidenceLevel: confidenceLevel.optional(),
      thinking: text(4000).optional(),
      // "I don't know": nothing answered, so no text, confidence or thinking is kept.
      idk: z.boolean().optional(),
    })
    .transform((entry) => (entry.idk === true || entry.answer === LEGACY_IDK_MARKER ? IDK_ANSWER : entry)),
])

const QUIZ = z.object({
  answers: z.record(z.string().regex(INDEX), quizAnswer).refine((a) => Object.keys(a).length <= 200),
  index: z.number().int().min(0).max(1000),
  predicted: z.number().int().min(0).max(1000).optional(),
})

const fadeGrade = z.enum(['got_it', 'partly', 'missed'])
const WORKED_EXAMPLE = z.object({
  // By the example's position; `sig` names its title, so a regenerated set does not inherit another example's work.
  items: z
    .record(
      z.string().regex(INDEX),
      z.object({
        sig: text(40),
        // What the student predicted for each hidden part (`step-2`, `why-0`).
        drafts: z.record(text(40), text(2000)).refine((d) => Object.keys(d).length <= 60),
        // What they did with each: opened it (or said "I don't know"), and the grade they gave.
        done: z.record(text(40), z.object({ idk: z.boolean(), grade: fadeGrade.nullable(), recorded: z.boolean() })).refine((d) => Object.keys(d).length <= 60),
        level: z.enum(['full', 'partial', 'problem_first']).optional(),
      })
    )
    .refine((items) => Object.keys(items).length <= 30),
})

const PAYLOADS: Record<DraftSurface, z.ZodType<unknown>> = {
  quiz: QUIZ,
  recall: z.object({ text: text(12_000), voice: z.boolean() }),
  reader_check: z.object({ answer: text(4000), revealed: z.boolean() }),
  explainer_check: z.object({ answer: text(4000) }),
  review: z.object({
    answer: text(4000),
    thinking: text(4000).optional(),
    confidence: confidence.optional(),
    confidenceLevel: confidenceLevel.optional(),
  }),
  // `title` names the problem: one stored without an id goes by its position, which the problem that replaces it may have too.
  practice: z.object({ answer: text(4000), working: text(8000), title: text(300).optional() }),
  // `sending`: the id of a send that was in flight (Ask), so a reload can tell an accepted question from an unsent one.
  ask: z.object({ text: text(4000), sending: z.string().uuid().optional(), sentAt: z.number().int().optional() }),
  worked_example: WORKED_EXAMPLE,
  reader: z.object({ chunkId: text(100), revision: text(64) }),
}

export type QuizDraftPayload = z.output<typeof QUIZ>
export type DraftPayloads = {
  quiz: QuizDraftPayload
  recall: { text: string; voice: boolean }
  reader_check: { answer: string; revealed: boolean }
  explainer_check: { answer: string }
  review: { answer: string; thinking?: string; confidence?: number; confidenceLevel?: string }
  practice: { answer: string; working: string; title?: string }
  ask: { text: string; sending?: string; sentAt?: number }
  worked_example: z.output<typeof WORKED_EXAMPLE>
  reader: { chunkId: string; revision: string }
}

export type PayloadCheck = { ok: true; payload: unknown } | { ok: false; reason: 'too_large' | 'invalid'; message: string }

/**
 * Checks a payload against the surface's shape and the size cap. Returns the cleaned payload (unknown
 * fields dropped, old quiz answer strings turned into objects), which is what gets stored.
 */
export function validateDraftPayload(surface: DraftSurface, payload: unknown): PayloadCheck {
  const bytes = payloadBytes(payload)
  if (bytes > MAX_DRAFT_BYTES) return { ok: false, reason: 'too_large', message: `Draft is ${bytes} bytes; the limit is ${MAX_DRAFT_BYTES}.` }
  const parsed = PAYLOADS[surface].safeParse(payload)
  if (!parsed.success) return { ok: false, reason: 'invalid', message: `Draft does not match the ${surface} shape.` }
  // Cleaning can only shrink a payload, except turning "a" into {"answer":"a"}: check again.
  if (payloadBytes(parsed.data) > MAX_DRAFT_BYTES) return { ok: false, reason: 'too_large', message: `Draft is larger than ${MAX_DRAFT_BYTES} bytes.` }
  return { ok: true, payload: parsed.data }
}
