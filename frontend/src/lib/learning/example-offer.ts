import type { TopicConceptState, TopicLearningState } from './next-activity'

/** The part of a topic's learning state that says whether a worked example can be offered. */
export type ExamplesState = Pick<TopicLearningState, 'exampleConceptIds' | 'examplesFailedAt'> & { concepts: Pick<TopicConceptState, 'id' | 'lastFailAt'>[] }

/**
 * What the worked examples can do for an idea that went badly (spec 8.1, rule 7), the one answer for every screen that
 * offers them: `read` when a written one covers it (any one, for no idea in particular); `write` when none are written yet,
 * so opening the page writes them. Writing needs the AI, and once it has failed it is offered again only after the idea fails
 * again. Pure, so the browser can use it.
 */
export function exampleOffer(s: ExamplesState, conceptId: string | null, aiUp: boolean): 'read' | 'write' | null {
  if (s.exampleConceptIds !== null) return conceptId === null || s.exampleConceptIds.includes(conceptId) ? 'read' : null
  const lastFailAt = s.concepts.find((concept) => concept.id === conceptId)?.lastFailAt ?? null
  const couldNotWrite = s.examplesFailedAt !== null && (lastFailAt === null || s.examplesFailedAt > lastFailAt)
  return aiUp && !couldNotWrite ? 'write' : null
}
