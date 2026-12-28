import { prisma } from '@/lib/db/prisma'
import { parsePracticeProblems } from '@/features/topic/content'
import { PRACTICE_DONE_SHARE } from '@/features/topic/practice-keys'

type PracticeRow = { contentId: string; problemIndex: number; problemTitle: string; stepsSolved: number }
type PracticeContentRow = { id: string; topicId: string; contentData: unknown; updatedAt: Date }

/**
 * The topics whose practice is worked through: at least 80% of the steps of the current problems are solved
 * (the share the topic path uses in the browser). Rows for problems the content has since replaced do not count.
 * Pure, so the Topics list and the next-activity state agree on it.
 */
export function practiceDoneTopics(contents: PracticeContentRow[], rows: PracticeRow[]): Set<string> {
  const done = new Set<string>()
  for (const content of contents) {
    const problems = parsePracticeProblems(content.contentData, content.updatedAt.toISOString())?.items ?? []
    const total = problems.reduce((sum, problem) => sum + problem.steps.length, 0)
    const solved = rows
      .filter((row) => row.contentId === content.id && problems[row.problemIndex]?.title === row.problemTitle)
      .reduce((sum, row) => sum + row.stepsSolved, 0)
    if (total > 0 && solved / total >= PRACTICE_DONE_SHARE) done.add(content.topicId)
  }
  return done
}

/**
 * The topics among these whose practice this student has worked through. The problems themselves are read only for
 * topics with a solved step: a topic nobody started cannot be done.
 */
export async function loadPracticeDone(userId: string, topicIds: string[]): Promise<Set<string>> {
  const rows = await prisma.practiceProgress.findMany({
    where: { userId, topicId: { in: topicIds }, stepsSolved: { gt: 0 } },
    select: { contentId: true, problemIndex: true, problemTitle: true, stepsSolved: true },
  })
  if (rows.length === 0) return new Set()
  const contents = await prisma.topicContent.findMany({
    where: { id: { in: [...new Set(rows.map((row) => row.contentId))] }, topicId: { in: topicIds }, contentType: 'interactive_examples' },
    select: { id: true, topicId: true, contentData: true, updatedAt: true },
  })
  return practiceDoneTopics(contents, rows)
}
