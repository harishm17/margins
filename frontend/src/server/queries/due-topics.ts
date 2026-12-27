import { dueBoundary, isReviewDue, type DueTopic } from '@/lib/learning/next-step'
import type { ShellTopic } from '@/server/queries/courses'

/** The confirmed topics whose review is due by the end of the student's today (see lib/learning/next-step.ts). */
export function dueTopicsOf(topics: ShellTopic[], now: Date, timeZone: string): DueTopic[] {
  const boundary = dueBoundary(now, timeZone)
  return topics
    .filter((topic) => topic.confirmed && isReviewDue(topic.dueAt, boundary))
    .map((topic) => ({ topicId: topic.id, name: topic.name, dueAt: topic.dueAt as string, mastery: topic.mastery, hasConcepts: topic.hasConcepts }))
}

/** The topics that have concepts, for the links that open a review. */
export function conceptTopicsOf(topics: ShellTopic[]): Set<string> {
  return new Set(topics.filter((topic) => topic.hasConcepts).map((topic) => topic.id))
}
