/**
 * Which topic a graded exam sends the student to first, and what may be said about it: "your weakest" is a claim about
 * scores, so it needs a fully graded topic with no lower one beside it.
 */

type Question = { topicId: string | null; topicName: string | null; studentAnswer: string | null; needsReview: boolean }
type Topic = { topicId: string | null; topicName: string; percent: number; linkable: boolean }

export type ReviewReason = 'weakest' | 'weakest_graded' | 'start' | 'blank'

/** The student wrote or picked something: a blank is not a wrong answer. */
export const isAnswered = (question: { studentAnswer: string | null }) => !!question.studentAnswer?.trim()

/** What a topic's score is worth: a topic left blank was not tested, and an answer that needs review holds no points until it is graded. */
export function topicStanding(questions: Question[]) {
  const answered = new Set(questions.filter(isAnswered).map((q) => q.topicId))
  const review = questions.filter((q) => q.needsReview)
  const isTopicAnswered = (topic: Pick<Topic, 'topicId'>) => !!topic.topicId && answered.has(topic.topicId)
  const isUngraded = (topic: Pick<Topic, 'topicId' | 'topicName'>) => review.some((q) => (topic.topicId ? q.topicId === topic.topicId : q.topicName === topic.topicName))
  return { isAnswered: isTopicAnswered, isUngraded, isScored: (topic: Pick<Topic, 'topicId' | 'topicName'>) => isTopicAnswered(topic) && !isUngraded(topic) }
}

/**
 * The weakest fully graded topic that has a page to open and something left to learn (topics come weakest first), else one left
 * blank, else one that waits for its grade.
 */
export function chooseReviewTopic<T extends Topic>({ topics, questions }: { topics: T[]; questions: Question[] }): { topic: T; because: ReviewReason } | { topic: null; because: null } {
  const { isAnswered: isTopicAnswered, isScored } = topicStanding(questions)
  const openable = topics.filter((topic) => topic.linkable && topic.topicId && topic.percent < 100)
  const topic = openable.find(isScored) ?? openable.find((other) => !isTopicAnswered(other)) ?? openable[0]
  if (!topic) return { topic: null, because: null }
  if (!isTopicAnswered(topic)) return { topic, because: 'blank' }
  // Level with another graded topic, or passed over a lower one that has no page: it is not "the" weakest.
  const contested = topics.some((other) => other !== topic && isScored(other) && other.percent <= topic.percent)
  if (!isScored(topic) || contested) return { topic, because: 'start' }
  return { topic, because: questions.some((q) => q.needsReview) ? 'weakest_graded' : 'weakest' }
}
