/**
 * The reference "Explain this mistake" carries to Ask: which graded question, by the attempt it was answered in and its
 * place in that attempt. Plain module so server and client code can both import it. It names an item and nothing more:
 * the server reads the question, the answers and the explanation from the attempt itself (reviewed-item-server.ts), so
 * a link can never say what the right answer is, or that an item is graded.
 */
export type ItemRef = { kind: 'quiz' | 'exam'; attemptId: string; index: number }

/** What Ask is told about a graded item the student has already been shown the answer to. Built on the server only. */
export type ReviewedItemFacts = {
  question: string
  /** What the student answered; empty when they left it blank. */
  studentAnswer: string
  correctAnswer: string
  explanation: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** "quiz.<attempt id>.<question index>", the form the reference takes in the Ask page's address. */
export function itemRefParam(ref: ItemRef): string {
  return `${ref.kind}.${ref.attemptId}.${ref.index}`
}

export function parseItemRef(value: unknown): ItemRef | null {
  if (typeof value === 'string') {
    const [kind, attemptId, index, ...rest] = value.split('.')
    if (rest.length > 0) return null
    return parseItemRef({ kind, attemptId, index: Number(index) })
  }
  if (!value || typeof value !== 'object') return null
  const { kind, attemptId, index } = value as Record<string, unknown>
  if (kind !== 'quiz' && kind !== 'exam') return null
  if (typeof attemptId !== 'string' || !UUID.test(attemptId)) return null
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 999) return null
  return { kind, attemptId, index }
}
