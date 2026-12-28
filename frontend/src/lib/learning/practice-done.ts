import { prisma } from '@/lib/db/prisma'
import { parsePracticeProblems } from '@/features/topic/content'
import { PRACTICE_DONE_SHARE, problemOfRow } from '@/features/topic/practice-keys'

type PracticeRow = { contentId: string; problemId: string | null; problemIndex: number; problemTitle: string; stepsSolved: number }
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
      .filter((row) => row.contentId === content.id && !!problemOfRow(row, problems))
      .reduce((sum, row) => sum + row.stepsSolved, 0)
    if (total > 0 && solved / total >= PRACTICE_DONE_SHARE) done.add(content.topicId)
  }
  return done
}

/** Which of these topics have their practice written, and which this student has worked through. */
export async function loadPracticeState(userId: string, topicIds: string[]): Promise<{ written: Set<string>; done: Set<string> }> {
  const [rows, contents] = await Promise.all([
    prisma.practiceProgress.findMany({
      where: { userId, topicId: { in: topicIds }, stepsSolved: { gt: 0 } },
      select: { contentId: true, problemId: true, problemIndex: true, problemTitle: true, stepsSolved: true },
    }),
    prisma.topicContent.findMany({
      where: { topicId: { in: topicIds }, contentType: 'interactive_examples' },
      select: { id: true, topicId: true, contentData: true, updatedAt: true },
    }),
  ])
  const written = contents.filter((content) => parsePracticeProblems(content.contentData, '') !== null)
  return { written: new Set(written.map((content) => content.topicId)), done: practiceDoneTopics(contents, rows) }
}
