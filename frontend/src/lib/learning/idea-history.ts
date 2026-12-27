/** How the student did on one idea, sitting by sitting: what a review question shows above it. Pure. */

/** Right without help, answered with help, or missed. */
export type PastResult = 'own' | 'help' | 'missed'
export type PastSitting = { at: string; result: PastResult }

export type PastAnswer = { source: string; score: number; assistance: number; sessionKey: string; createdAt: Date; metadata: unknown }

/** A guess before the topic was learned, credit from a related idea, and reading are not answers the student would remember giving. */
const NOT_ANSWERS = new Set(['warmup', 'implicit', 'instruction'])
const RIGHT = 0.75
const SHOWN = 3

const saidDontKnow = (metadata: unknown) => !!metadata && typeof metadata === 'object' && (metadata as { idk?: unknown }).idk === true

/**
 * The last few sittings, oldest first. One miss makes the sitting a miss, and any help makes it an answer with help. With fewer
 * than two sittings there is no history to show, so the list is empty.
 */
export function pastSittings(answers: PastAnswer[]): PastSitting[] {
  const sittings = new Map<string, PastSitting>()
  const inOrder = answers.filter((answer) => !NOT_ANSWERS.has(answer.source)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  for (const answer of inOrder) {
    const missed = saidDontKnow(answer.metadata) || (answer.assistance === 0 && answer.score < RIGHT)
    const result: PastResult = missed ? 'missed' : answer.assistance > 0 ? 'help' : 'own'
    const before = sittings.get(answer.sessionKey)?.result
    // Set again after a delete, so a sitting stands where its last answer does.
    sittings.delete(answer.sessionKey)
    sittings.set(answer.sessionKey, {
      at: answer.createdAt.toISOString(),
      result: before === 'missed' || result === 'missed' ? 'missed' : before === 'help' || result === 'help' ? 'help' : 'own',
    })
  }
  const all = [...sittings.values()]
  return all.length < 2 ? [] : all.slice(-SHOWN)
}
