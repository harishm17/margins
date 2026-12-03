import { prisma } from '@/lib/db/prisma'
import {
  extractQuestionsFromContent,
  extractTextFromNotes,
  filterConceptQuestions,
  normalizeVoiceQuestion,
  type VoiceQuestion,
} from '@/lib/voice/concept'
import type { VoiceQuizStatus } from '@/features/voice/quiz-status'

// What the voice coach can ask from a topic, read from the database without a model call. Kept apart from
// drill-pack.ts, which writes questions with the model, so a screen or route that only counts questions (the lobby,
// the topic page, project health) never imports the model client.

export const dedupeQuestions = (questions: VoiceQuestion[]) => {
  const seen = new Set<string>()
  return questions.filter((question) => {
    const key = question.question_text.trim().toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export type TopicWithContent = { id: string; name: string; content: { contentType: string; contentData: unknown }[] }

/**
 * The topic's quiz questions as the voice coach can use them: every standard set written for the topic, newest first,
 * then the quiz stored with the topic, each question once. A "Fix it now" or "New questions" set becomes the topic's
 * quiz, and reading only that one shrank the drill to the few of its questions that can be asked aloud (finding 81);
 * newest first also puts the set written on the ideas the student missed at the front. `total` counts them all,
 * `usable` those the coach can ask aloud.
 */
export async function topicQuizQuestions(topic: TopicWithContent): Promise<{ total: number; usable: VoiceQuestion[] }> {
  return quizQuestionsOf(topic, await standardSets([topic.id]))
}

type StoredSet = { topicId: string; questions: unknown }

/** The standard sets of these topics, newest first, in one query. */
function standardSets(topicIds: string[]): Promise<StoredSet[]> {
  return prisma.topicQuiz.findMany({ where: { topicId: { in: topicIds }, kind: 'standard' }, orderBy: { createdAt: 'desc' }, select: { topicId: true, questions: true } })
}

function quizQuestionsOf(topic: TopicWithContent, allSets: StoredSet[]): { total: number; usable: VoiceQuestion[] } {
  const sets = allSets.filter((set) => set.topicId === topic.id)
  const stored = extractQuestionsFromContent(topic.content.find((c) => c.contentType === 'topic_quiz')?.contentData)
  const all = dedupeQuestions(
    [...sets.flatMap((set) => extractQuestionsFromContent(set.questions)), ...stored]
      .map((q) => normalizeVoiceQuestion(q))
      .filter((q): q is VoiceQuestion => q !== null)
      .map((q) => ({ ...q, source: 'topic_quiz', topic_id: topic.id }))
  )
  return { total: all.length, usable: filterConceptQuestions(all) }
}

/**
 * What these topics can be asked from, worked out without a model call: `usable` quiz questions the coach can ask aloud,
 * `writable` topics that have none but have notes the coach writes questions from at Start, and `total` quiz questions of
 * any kind (the ones that cannot be asked aloud included). The lobby's status and the project health route both read this,
 * so neither says "ready" for a topic whose questions are only a promise.
 */
export async function voiceQuestionSupply(topicIds: string[], userId: string): Promise<{ usable: number; writable: number; total: number }> {
  const supply = { usable: 0, writable: 0, total: 0 }
  if (topicIds.length === 0) return supply
  const topics = await prisma.topic.findMany({
    where: { id: { in: topicIds }, project: { userId } },
    include: { content: { select: { contentType: true, contentData: true } } },
  })
  // One query for every topic's sets: the project health route counts a whole course.
  const sets = await standardSets(topics.map((topic) => topic.id))
  for (const topic of topics) {
    const quiz = quizQuestionsOf(topic, sets)
    supply.total += quiz.total
    supply.usable += quiz.usable.length
    if (quiz.usable.length === 0 && extractTextFromNotes(topic.content.find((c) => c.contentType === 'section_notes')?.contentData)) supply.writable += 1
  }
  return supply
}

/**
 * Whether Quiz me can begin on these topics, so the lobby can say so before Start. `ready`: a quiz question the coach can
 * ask aloud exists. `writes`: none does but a topic has notes, so Start writes the questions (about a minute, and kept for
 * next time); this used to say "ready" and then fail at Start (production walk 2026-12-03). Otherwise it says which is
 * missing: no quiz at all, or a quiz whose questions are all working that cannot be asked out loud.
 */
export async function voiceQuizStatus(topicIds: string[], userId: string): Promise<VoiceQuizStatus> {
  const supply = await voiceQuestionSupply(topicIds, userId)
  if (supply.usable > 0) return { state: 'ready' }
  if (supply.writable > 0) return { state: 'writes' }
  return { state: 'missing', reason: supply.total > 0 ? 'not_speakable' : 'no_quiz', total: supply.total }
}
