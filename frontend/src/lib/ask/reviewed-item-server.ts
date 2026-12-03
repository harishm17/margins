import { prisma } from '@/lib/db/prisma'
import { buildQuestionResults, readOverall } from '@/lib/exams/results'
import { normalizeAnswers, plainAnswers } from '@/lib/learning/quiz-answers'
import { buildReview } from '@/lib/learning/quiz-review'
import { loadQuizQuestions } from '@/lib/learning/quiz-sets'
import { toPublicQuestions } from '@/lib/learning/quiz-questions'
import { formatAnswer, formatKey } from '@/features/topic/quiz-format'
import { ownedTopic } from '@/server/owned'
import { parseItemRef, type ItemRef, type ReviewedItemFacts } from './reviewed-item'

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/**
 * The facts of a graded item for an Ask turn, or null. Null is the answer to every doubt: a reference that is malformed,
 * names another student's attempt or another course's, an attempt that is not finished and graded (its answers are not
 * shown yet), a question that is not there, or one the student got fully right (the review shows no key for it). The caller
 * drops the reference then and the turn is an ordinary Ask turn.
 */
export async function loadReviewedItem(userId: string, projectId: string, raw: unknown): Promise<{ ref: ItemRef; facts: ReviewedItemFacts } | null> {
  const ref = parseItemRef(raw)
  if (!ref) return null
  const facts = ref.kind === 'quiz' ? await quizFacts(userId, projectId, ref) : await examFacts(userId, projectId, ref)
  // A question with no text or no key cannot be explained (the AI service refuses an item without its question, and the
  // thread keeps its reference, so every later turn would fail), so it is dropped like any other doubt.
  return facts && facts.question.trim() && facts.correctAnswer ? { ref, facts } : null
}

async function quizFacts(userId: string, projectId: string, ref: ItemRef): Promise<ReviewedItemFacts | null> {
  // A quiz attempt exists only once the quiz is graded, and the review page releases its key.
  const attempt = await prisma.quizAttempt.findFirst({
    where: { id: ref.attemptId, userId, topic: { projectId } },
    select: { topicId: true, quizSetId: true, answers: true, results: true },
  })
  if (!attempt) return null
  const topic = await ownedTopic(userId, attempt.topicId, projectId)
  if (!topic) return null
  const questions = await loadQuizQuestions(topic, attempt.quizSetId)
  const raw = questions?.[ref.index]
  if (!questions || !raw) return null
  const given = plainAnswers(normalizeAnswers(attempt.answers))
  const review = buildReview(questions, attempt.results, given)[ref.index]
  if (!review || review.isCorrect) return null
  const question = toPublicQuestions(questions)[ref.index]
  if (!question) return null
  return {
    question: question.question_text,
    studentAnswer: formatAnswer(question, given[String(ref.index)]),
    correctAnswer: review.correctAnswer ? formatKey(question, review.correctAnswer) : '',
    explanation: review.explanation,
  }
}

async function examFacts(userId: string, projectId: string, ref: ItemRef): Promise<ReviewedItemFacts | null> {
  const submission = await prisma.examSubmission.findFirst({
    where: { id: ref.attemptId, userId, status: 'submitted', sampleExam: { projectId } },
    select: { answers: true, aiGrading: true, sampleExam: { select: { questions: true } } },
  })
  // Submitted and graded: until then the results page shows no key.
  if (!submission || !readOverall(submission.aiGrading)) return null
  const result = buildQuestionResults(submission.sampleExam.questions, submission.aiGrading, submission.answers)[ref.index]
  if (!result || result.isCorrect) return null
  const rawList = Array.isArray(submission.sampleExam.questions) ? (submission.sampleExam.questions as unknown[]) : []
  const rawQuestion = rawList[ref.index]
  const explanation = rawQuestion && typeof rawQuestion === 'object' ? text((rawQuestion as Record<string, unknown>).explanation) : ''
  return {
    question: result.questionText,
    studentAnswer: result.studentAnswer ?? '',
    correctAnswer: result.correctAnswer,
    explanation: explanation || result.feedback || '',
  }
}
