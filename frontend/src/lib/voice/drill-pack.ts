import { applyPendingQuizResults } from '@/lib/learning/quiz-submissions'
import { prisma } from '@/lib/db/prisma'
import {
  extractQuestionsFromContent,
  extractTextFromNotes,
  filterConceptQuestions,
  normalizeVoiceQuestion,
  VoiceQuestion,
} from '@/lib/voice/concept'
import { aiServiceHeaders } from '@/lib/ai-service/headers'
import { callSignal } from '@/lib/ai-service/client-signal'
import { promptsV2 } from '@/lib/prompt-revision'
import type { VoiceQuizStatus } from '@/features/voice/quiz-status'

import { rankWeakestTopics } from '@/server/queries/voice-rank'
import { SPRINT_MAX_QUESTIONS, SPRINT_QUESTIONS_PER_TOPIC, type SprintPreview } from './sprint-size'

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000'
const MAX_NOTES_CHARS = 24000

/**
 * How long Start waits for questions written from the notes. Ten questions are about 4,300 output tokens, which took
 * more than the old 20 s on Haiku: the request failed after the model had been paid for (production walk 2026-12-03).
 * The wait is sized to the real time (a minute or so, with a busy lane on top), not to a request that "should" be quick.
 * Nothing is lost if it is still exceeded: the AI service finishes a topic's set and keeps it (voice_drill_sets), so
 * the next Start gets it back at once, and the lobby says the questions are being written while the student waits.
 */
export const DRILL_WAIT_MS = 150_000

/** The AI service refused the drill because its voice flag differs from the web app's (R9). */
export const PROMPTS_MISMATCH = 'PROMPTS_MISMATCH'
export class PromptsMismatchError extends Error {
  readonly code = PROMPTS_MISMATCH
  constructor() {
    super(PROMPTS_MISMATCH)
    this.name = 'PromptsMismatchError'
  }
}

/**
 * The questions could not be written just now: the AI service failed, timed out or refused (the day's allowance, an
 * outage). Not the same as a topic with nothing to ask about: that one sends the student to create notes and a quiz,
 * which they already have. `code` is the service's error code, for the words the student is shown.
 */
export class DrillGenerationError extends Error {
  constructor(readonly code: string) {
    super(`Drill generation failed: ${code}`)
    this.name = 'DrillGenerationError'
  }
}

async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error_code?: unknown }
    return typeof body.error_code === 'string' ? body.error_code : null
  } catch {
    return null
  }
}

const dedupeQuestions = (questions: VoiceQuestion[]) => {
  const seen = new Set<string>()
  return questions.filter((question) => {
    const key = question.question_text.trim().toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Who the drill generation is billed to (the AI service writes both on the ledger). */
type Billing = { userId: string; projectId: string }

const buildConceptQuestionsFromNotes = async (
  billing: Billing,
  topicName: string,
  topicId: string,
  notesText: string,
  count: number
): Promise<VoiceQuestion[]> => {
  let response: Response
  try {
    response = await fetch(`${AI_SERVICE_URL}/voice/generate-drill`, {
      method: 'POST',
      signal: callSignal(DRILL_WAIT_MS),
      headers: aiServiceHeaders(),
      body: JSON.stringify({
        user_id: billing.userId,
        project_id: billing.projectId,
        topic: topicName,
        topic_id: topicId,
        notes: notesText.slice(0, MAX_NOTES_CHARS),
        count,
        difficulty: 'medium',
        // R9: refused with 409 PROMPTS_MISMATCH when the AI service's voice flag differs from this one.
        prompts_v2_voice: promptsV2('voice'),
      }),
    })
  } catch {
    // Not reachable, or no answer in time.
    throw new DrillGenerationError('VOICE_UNAVAILABLE')
  }

  if (!response.ok) {
    const code = await errorCodeOf(response)
    // A half-set voice flag is refused, and the student is told to try again shortly.
    if (response.status === 409 && code === PROMPTS_MISMATCH) throw new PromptsMismatchError()
    // Any other failure is a failure, said as one: an empty list here read as "this topic has no quiz".
    throw new DrillGenerationError(code ?? 'VOICE_UNAVAILABLE')
  }

  const data = await response.json().catch(() => {
    throw new DrillGenerationError('LLM_BAD_OUTPUT')
  })
  const questions = Array.isArray(data.questions) ? data.questions : []
  return dedupeQuestions(filterConceptQuestions(
    questions
      .map((q: unknown) => normalizeVoiceQuestion((q || {}) as Partial<VoiceQuestion>))
      .filter((q: VoiceQuestion | null): q is VoiceQuestion => q !== null)
      .map((q: VoiceQuestion) => ({ ...q, source: q.source || 'generated' }))
  ))
}

type TopicWithContent = { id: string; name: string; content: { contentType: string; contentData: unknown }[] }

/** Quiz me on one topic asks at most this many questions. */
export const QUIZ_ME_MAX_QUESTIONS = 10

/**
 * The topic's quiz questions as the voice coach can use them: every standard set written for the topic, newest first,
 * then the quiz stored with the topic, each question once. A "Fix it now" or "New questions" set becomes the topic's
 * quiz, and reading only that one shrank the drill to the few of its questions that can be asked aloud (finding 81);
 * newest first also puts the set written on the ideas the student missed at the front. `total` counts them all,
 * `usable` those the coach can ask aloud.
 */
async function topicQuizQuestions(topic: TopicWithContent): Promise<{ total: number; usable: VoiceQuestion[] }> {
  const sets = await prisma.topicQuiz.findMany({ where: { topicId: topic.id, kind: 'standard' }, orderBy: { createdAt: 'desc' }, select: { questions: true } })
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
  for (const topic of topics) {
    const quiz = await topicQuizQuestions(topic)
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

export const buildTopicQuestionSet = async (
  topicId: string,
  userId: string
): Promise<VoiceQuestion[]> => {
  const topic = await prisma.topic.findFirst({
    where: {
      id: topicId,
      project: { userId },
    },
    include: {
      content: true,
    },
  })

  if (!topic) {
    return []
  }

  const questions = (await topicQuizQuestions(topic)).usable

  if (questions.length > 0) {
    return questions.slice(0, QUIZ_ME_MAX_QUESTIONS)
  }

  const notesContent = topic.content.find(c => c.contentType === 'section_notes')
  const notesText = extractTextFromNotes(notesContent?.contentData)
  if (!notesText) {
    return []
  }

  const generated = await buildConceptQuestionsFromNotes({ userId, projectId: topic.projectId }, topic.name, topic.id, notesText, 10)
  return dedupeQuestions(generated.map(q => ({ ...q, topic_id: topic.id })))
}

/** One topic of a quick round: the questions it has ready (no model call), and its notes when it has none. */
type SprintTopic = { id: string; name: string; ready: VoiceQuestion[]; notes: string | null }

/** The topics a quick round covers (voice-rank.ts), weakest first, with what each can be asked from. */
async function sprintTopics(projectId: string, userId: string): Promise<SprintTopic[]> {
  await applyPendingQuizResults(userId)
  const topics = await prisma.topic.findMany({
    where: { projectId, project: { userId }, userConfirmed: true },
    // In course order, so topics that tie (none opened yet) are taken the same way every time.
    orderBy: { orderIndex: 'asc' },
    include: {
      content: true,
      progress: { where: { userId }, select: { quizScore: true, quizCompleted: true, notesCompleted: true, examplesCompleted: true } },
    },
  })
  const chosen = rankWeakestTopics(topics.map((topic) => ({ ...topic, progress: topic.progress[0] ?? null })))
  return Promise.all(
    chosen.map(async (topic) => {
      const ready = (await topicQuizQuestions(topic)).usable.slice(0, SPRINT_QUESTIONS_PER_TOPIC)
      const notes = ready.length > 0 ? null : extractTextFromNotes(topic.content.find((c) => c.contentType === 'section_notes')?.contentData) || null
      return { id: topic.id, name: topic.name, ready, notes }
    })
  )
}

const sprintPack = (questions: VoiceQuestion[]) => dedupeQuestions(questions).slice(0, SPRINT_MAX_QUESTIONS)

/**
 * What a quick round has before it starts, worked out without a model call, so the lobby can state its real size
 * (finding 83: it promised "up to 12 questions" for a round that had 4). `ready` is the number of questions it can ask
 * now; `writes` names the topics that have notes and no question the coach can ask aloud: theirs are written at Start.
 */
export async function sprintPreview(projectId: string, userId: string): Promise<SprintPreview> {
  const topics = await sprintTopics(projectId, userId)
  return {
    ready: sprintPack(topics.flatMap((topic) => topic.ready)).length,
    writes: topics.filter((topic) => topic.notes).map((topic) => topic.name),
  }
}

export const buildSprintQuestionSet = async (
  projectId: string,
  userId: string
): Promise<VoiceQuestion[]> => {
  let failed: DrillGenerationError | null = null

  // The topics' questions are written side by side: one after another, three topics would wait three generations
  // (each about a minute, DRILL_WAIT_MS) before the round could start.
  const perTopic = await Promise.all(
    (await sprintTopics(projectId, userId)).map(async (topic) => {
      let questions = topic.ready
      if (topic.notes) {
        try {
          questions = (await buildConceptQuestionsFromNotes({ userId, projectId }, topic.name, topic.id, topic.notes, 6))
            .map(q => ({ ...q, topic_id: topic.id }))
            .slice(0, SPRINT_QUESTIONS_PER_TOPIC)
        } catch (error) {
          // One topic's questions could not be written: the sprint goes on with the others.
          if (!(error instanceof DrillGenerationError)) throw error
          failed ??= error
          return []
        }
      }
      return questions.map(q => ({
        ...q,
        source: q.source || topic.name,
        topic_id: q.topic_id || topic.id,
      }))
    })
  )
  const combined = perTopic.flat()

  const pack = sprintPack(combined)
  // Nothing to ask, and writing questions failed on the way: that failure is the reason, not a course without a quiz.
  if (pack.length === 0 && failed) throw failed
  return pack
}
