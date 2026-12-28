// The server draft of an explainer "Check yourself" block (spec §18.7, surface explainer_check): its key and its payload.
// No database or React imports.

import { parseDraftKey, shortHash } from './draft-contract'

export type ExplainerCheckDraft = { answer: string }

/**
 * The scope key `<topicId>:<blockId>`. The block id names where the explainer put the block (`scope`: the notes, or one
 * gap's explanation) and the question, so a block keeps its draft when the page is shown again and two blocks on a page never share one. Null when the parts do not make a valid key.
 */
export function explainerCheckKey(topicId: string, scope: string, question: string): string | null {
  const safe = scope.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60)
  const key = `${topicId}:${safe}-${shortHash(question.trim().replace(/\s+/g, ' '))}`
  return parseDraftKey('explainer_check', key) ? key : null
}

export function parseExplainerCheckDraft(raw: unknown): ExplainerCheckDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const answer = (raw as Record<string, unknown>).answer
  return typeof answer === 'string' && answer !== '' ? { answer } : null
}
