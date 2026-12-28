import { prisma } from '@/lib/db/prisma'
import type { OwnedTopic } from '@/server/owned'
import { asQuestionList } from './quiz-questions'

type RawQuestion = Record<string, unknown>

/** The first quiz, stored before quiz sets existed, lives in topic_content. */
async function loadLegacyQuestions(topic: OwnedTopic): Promise<RawQuestion[] | null> {
  const content = await prisma.topicContent.findUnique({
    where: { topicId_contentType: { topicId: topic.id, contentType: 'topic_quiz' } },
    select: { contentData: true },
  })
  return asQuestionList(content?.contentData)
}

/** The oldest set row of a topic that parses: the first quiz, once the topic has set rows. */
async function loadOldestSet(topic: OwnedTopic): Promise<RawQuestion[] | null> {
  const sets = await prisma.topicQuiz.findMany({ where: { topicId: topic.id, kind: { in: ['standard', 'retry'] } }, orderBy: { createdAt: 'asc' }, select: { questions: true } })
  for (const set of sets) {
    const questions = asQuestionList(set.questions)
    if (questions) return questions
  }
  return null
}

/**
 * The stored questions (with answer keys) for grading and review. Never send these to the
 * browser before the student has submitted. Without a set id this is the first quiz, resolved as
 * `loadAllQuizQuestionSets` resolves the key `null`: the oldest set row, or the topic_content copy
 * while the topic has none. topic_content alone is wrong once a second set exists, since each new set
 * overwrites it, so an attempt on the first quiz would be paired with the newest set's questions.
 */
export async function loadQuizQuestions(
  topic: OwnedTopic,
  quizSetId: string | null | undefined
): Promise<RawQuestion[] | null> {
  if (!quizSetId) return (await loadOldestSet(topic)) ?? loadLegacyQuestions(topic)
  const set = await prisma.topicQuiz.findFirst({
    where: { id: quizSetId, topicId: topic.id },
    select: { questions: true },
  })
  return asQuestionList(set?.questions)
}

/**
 * Every quiz set of each topic, by topic id and then by set id. Attempts taken on the first quiz (stored before sets
 * existed) have no set id, so that quiz is under the key `null`: it is the topic_content copy, until
 * the topic gets a set row. Writing the first set row copies the first quiz into it (oldest), and the
 * content row is then overwritten by the new set, so from then on `null` is the oldest set.
 */
export async function loadQuizQuestionSetsOf(topics: OwnedTopic[]): Promise<Map<string, Map<string | null, RawQuestion[]>>> {
  const byTopic = new Map<string, Map<string | null, RawQuestion[]>>(topics.map((topic) => [topic.id, new Map()]))
  if (topics.length === 0) return byTopic
  const topicId = { in: topics.map((topic) => topic.id) }
  const [sets, legacy] = await Promise.all([
    prisma.topicQuiz.findMany({ where: { topicId, kind: { in: ['standard', 'retry'] } }, orderBy: { createdAt: 'asc' }, select: { id: true, topicId: true, questions: true } }),
    prisma.topicContent.findMany({ where: { topicId, contentType: 'topic_quiz' }, select: { topicId: true, contentData: true } }),
  ])
  for (const set of sets) {
    const questions = asQuestionList(set.questions)
    const map = byTopic.get(set.topicId)
    if (!questions || !map) continue
    map.set(set.id, questions)
    if (!map.has(null)) map.set(null, questions)
  }
  for (const row of legacy) {
    const questions = asQuestionList(row.contentData)
    const map = byTopic.get(row.topicId)
    if (questions && map && !map.has(null)) map.set(null, questions)
  }
  return byTopic
}

/** Every quiz set of one topic, keyed by set id (`loadQuizQuestionSetsOf` says what `null` is). */
export async function loadAllQuizQuestionSets(topic: OwnedTopic): Promise<Map<string | null, RawQuestion[]>> {
  return (await loadQuizQuestionSetsOf([topic])).get(topic.id) ?? new Map()
}
