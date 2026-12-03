/**
 * POST /topics/confirm against a real, migrated Postgres (DATABASE_URL). Skipped without one.
 *
 * Bug kept away (production walk, 2026-12-03): a plan made while the review page was open replaced the topics on screen,
 * and Confirm confirmed the new list, which the student never saw.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'

type Prisma = typeof import('@/lib/db/prisma').prisma
type Handler = (request: NextRequest, context: { params: Promise<{ projectId: string }> }) => Promise<Response>

let prisma: Prisma
let setTestSession: typeof import('@/lib/auth/get-session').setTestSession
let confirm: Handler
let available = false
const userIds: string[] = []

before(async () => {
  ;({ prisma } = await import('@/lib/db/prisma'))
  ;({ setTestSession } = await import('@/lib/auth/get-session'))
  available = await prisma.$queryRaw`SELECT 1 FROM topics LIMIT 1`.then(
    () => true,
    () => false
  )
  if (available) confirm = (await import('./route')).POST as unknown as Handler
})
after(async () => {
  if (!prisma) return
  if (available && userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } })
  await prisma.$disconnect()
})

/** A course with two found topics waiting for Confirm. */
async function course() {
  const user = await prisma.user.create({ data: { email: `tc-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com` } })
  userIds.push(user.id)
  setTestSession({ user: { id: user.id, email: user.email, name: null } })
  const project = await prisma.project.create({ data: { userId: user.id, name: 'P' } })
  const topics = await Promise.all(
    ['Sorted arrays', 'Hashing'].map((name, orderIndex) => prisma.topic.create({ data: { projectId: project.id, name, orderIndex } }))
  )
  return { user, project, shown: topics.map((topic) => topic.id) }
}

const post = (projectId: string, body: unknown) =>
  confirm(
    new NextRequest(`http://localhost/api/projects/${projectId}/topics/confirm`, { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ projectId }) }
  )

const confirmedCount = (projectId: string) => prisma.topic.count({ where: { projectId, userConfirmed: true } })

const cases: Array<{ name: string; change: (c: Awaited<ReturnType<typeof course>>) => Promise<unknown>; status: number }> = [
  { name: 'the list on screen is confirmed', change: async () => undefined, status: 200 },
  {
    name: 'a topic found after the page loaded stops Confirm',
    change: (c) => prisma.topic.create({ data: { projectId: c.project.id, name: 'Word-RAM model', orderIndex: 2 } }),
    status: 409,
  },
  {
    name: 'topics being found again stop Confirm',
    change: (c) =>
      prisma.processingJob.create({ data: { userId: c.user.id, projectId: c.project.id, jobType: 'extract_topics', status: 'processing' } }),
    status: 409,
  },
]

for (const { name, change, status } of cases) {
  test(name, async (t) => {
    if (!available) return t.skip('no migrated test database')
    const c = await course()
    await change(c)
    const response = await post(c.project.id, { topicIds: c.shown })
    assert.equal(response.status, status)
    assert.equal(await confirmedCount(c.project.id), status === 200 ? 2 : 0)
  })
}
