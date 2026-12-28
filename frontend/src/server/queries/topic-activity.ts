import { loadTopicLearningStates, resolveTopicActivities } from '@/lib/learning/next-activity-server'
import { nextPathStep } from '@/features/topic/activity-copy'
import { nextStepWords, pathGlyphs, pathSteps, type PathGlyph } from '@/features/topic/path-steps'
import type { NextStep } from '@/lib/learning/next-step'
import { overlayActivity, overlayPlanItem, wantsTopicActivity, type ActivityOverlay } from '@/features/topic/step-activity'

/**
 * Today's tasks worded by their topics' next activities (spec §8.1): the reason is the activity's sentence, the button its
 * verb, the address where it opens. Reviews, exams and a finished day are returned as they are. Today, Home and the end of
 * a task all go through here, the plan page through `topicActivities`, and the topic page uses the same
 * resolver, so all of them agree.
 */
export async function withTopicActivity(userId: string, courseId: string, step: NextStep, topics: TopicRef[], listConfirmed: boolean): Promise<NextStep> {
  const first = wantsTopicActivity(step)
  const rest = step.then.flatMap((item) => (item.topicId && (item.kind === 'learn' || item.kind === 'quiz') ? [item.topicId] : []))
  const activities = await topicActivities(userId, courseId, [...(first ? [first] : []), ...rest], topics, listConfirmed)
  const worded = first && activities[first] ? overlayActivity(step, activities[first]) : step
  return { ...worded, then: worded.then.map((item) => (item.topicId ? overlayPlanItem(item, activities[item.topicId]) : item)) }
}

type TopicRef = { id: string; unitId: string | null; confirmed: boolean; name: string }

export type TopicPathSummary = { glyphs: PathGlyph[]; nextWords: string }

/**
 * Each topic's path for the Topics list: the steps it offers, which are done, and what is next in words. Every topic is read
 * with the loader and the cascade the topic page uses, and its steps are decided by the same `pathSteps`, so a row names the
 * step that the topic's own path tags as Next.
 */
export async function topicPaths(
  userId: string,
  courseId: string,
  rows: { id: string; progress: { notes: boolean; quizScore: number | null } }[],
  topics: TopicRef[],
  listConfirmed: boolean
): Promise<Record<string, TopicPathSummary>> {
  const states = await loadTopicLearningStates({ userId, topicIds: rows.map((row) => row.id) })
  const activities = await resolveTopicActivities({ userId, courseId, topics, listConfirmed, states })
  return Object.fromEntries(
    rows.map((row) => {
      const state = states.get(row.id)!
      const next = activities.get(row.id)!
      const steps = pathSteps({
        hasConcepts: state.concepts.length > 0,
        warmupReady: state.warmupReady,
        warmupDone: state.warmupAt !== null,
        readDone: state.readAt !== null,
        preparingConcepts: false,
      })
      const done = {
        warmup: state.warmupAt !== null,
        read: state.readAt !== null || row.progress.notes,
        recall: state.recallAt !== null,
        practice: state.practiceDone,
        quiz: row.progress.quizScore !== null,
      }
      // The step the topic's own path tags Next: the same function the path bar uses.
      const glyphs = pathGlyphs({ steps, done, nextStep: nextPathStep(next, steps, done) })
      return [row.id, { glyphs, nextWords: nextStepWords(next.kind) }] as const
    })
  )
}

/** The next activity of each of these topics, with its address, for every screen that names it. */
export async function topicActivities(
  userId: string,
  courseId: string,
  topicIds: string[],
  topics: TopicRef[],
  listConfirmed: boolean
): Promise<Record<string, ActivityOverlay>> {
  const names = new Map(topics.map((topic) => [topic.id, topic.name]))
  const known = [...new Set(topicIds)].filter((id) => names.has(id))
  if (known.length === 0) return {}
  const states = await loadTopicLearningStates({ userId, topicIds: known })
  const activities = await resolveTopicActivities({ userId, courseId, topics, listConfirmed, states })
  return Object.fromEntries([...activities].map(([id, { kind, reason, href }]) => [id, { kind, reason, href, topicName: names.get(id) ?? '' }]))
}
