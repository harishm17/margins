import { expect, type APIResponse } from '@playwright/test'
import { Prisma, PrismaClient } from '@prisma/client'
import { endStagedOutage, stageOutage } from './outage'

/** The database the stack under test uses. DATABASE_URL must be set: no default, so a spec can never
 * write into somebody else's database by accident. */
export const e2eDatabaseUrl = () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('Set DATABASE_URL to the database of the stack under test')
  return url
}

/** Rows of `study_drafts` that hold a draft: a cleared one stays as an empty row (src/lib/drafts/draft-store.ts). */
export const LIVE_DRAFT = { payload: { not: Prisma.JsonNull } } satisfies Prisma.StudyDraftWhereInput

/**
 * Runs `run` with a Prisma client on the stack's database, and disconnects afterwards. No query may take longer than
 * `timeoutMs`: the database cancels it then. The connection gives up as well, should the database not answer at all.
 */
export async function withPrisma<T>(run: (prisma: PrismaClient) => Promise<T>, timeoutMs = 60_000): Promise<T> {
  const url = new URL(e2eDatabaseUrl())
  url.searchParams.set('options', `-c statement_timeout=${Math.max(1, Math.ceil(timeoutMs))}`)
  // Whole seconds, and 0 would mean no limit.
  const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)))
  for (const limit of ['connect_timeout', 'pool_timeout', 'socket_timeout']) url.searchParams.set(limit, seconds)
  const prisma = new PrismaClient({ datasourceUrl: url.href, log: [] })
  try {
    return await run(prisma)
  } finally {
    await prisma.$disconnect()
  }
}

/**
 * The staged outage is over: the provider answers again (`stageOutage`), the shared AI status clears and the waiting grading job is made due now, so the
 * AI service's reaper (every 5 s in the e2e stack) sends it again on its next tick instead of after its 30 s
 * recheck. It repeats until the job has left the waiting state, so a stray write to the shared status by other
 * work, or a dispatch that was lost (which would cost the job's 120 s lease), costs a few seconds and not the test.
 * It logs a warning whenever it had to clear or nudge a second time, so a recurrence is visible in the run output.
 */
export async function endOutage(targetKey: string, timeoutMs = 90_000): Promise<void> {
  endStagedOutage()
  const deadline = Date.now() + timeoutMs
  for (let round = 1; ; round++) {
    const waiting = await withPrisma(async (prisma) => {
      const cleared = await prisma.aiStatus.deleteMany({})
      // The first clear is the outage ending; a later one means something else marked the AI unavailable again.
      if (round > 1 && cleared.count > 0) console.warn(`[endOutage] ${targetKey}: the AI status was marked unavailable again and was cleared again (round ${round})`)
      const job = await prisma.processingJob.findFirstOrThrow({ where: { targetKey }, select: { status: true, stage: true } })
      // Waiting for the AI is stage waiting_for_ai on a pending job, for exam and quiz grading alike.
      if (job.status !== 'pending' || job.stage !== 'waiting_for_ai') return false
      await prisma.processingJob.updateMany({
        where: { targetKey, status: 'pending', stage: 'waiting_for_ai' },
        data: { leaseUntil: new Date(Date.now() - 1000) },
      })
      if (round > 1) console.warn(`[endOutage] ${targetKey}: still waiting after ${round - 1} nudge(s) of the reaper; made it due again`)
      return true
    })
    if (!waiting) return
    if (Date.now() > deadline) throw new Error(`The reaper did not pick up ${targetKey} within ${timeoutMs} ms of the outage ending`)
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}

/**
 * An outage as the whole app meets it: the shared AI status says unavailable and every model call fails. It is for what
 * a page shows while the AI is down; for what a failed request does to an open page use `failsInOutage` (outage.ts).
 * Pair it with `markAiAvailable` in afterEach so no other spec sees it. The calls must fail too: any call that succeeds clears the
 * status (record_success in ai_status.py), so a background job of the course on the page could end the "outage" in the
 * middle of a test ("explain this" in topic-path.spec.ts passed only on a second try, 11 times in 150 CI runs).
 */
export async function markAiUnavailable() {
  const reason = 'LLM_CREDIT_EXHAUSTED'
  stageOutage(reason)
  await withPrisma((prisma) => {
    const now = new Date()
    const row = { state: 'unavailable', reason, since: now, checkedAt: now, detail: 'e2e' }
    return prisma.aiStatus.upsert({ where: { id: 'global' }, create: { id: 'global', ...row }, update: row })
  })
}

/** How long the status must stay clear: a call that failed just before the outage ended writes its row within this. */
const STATUS_QUIET_MS = 1_000

/**
 * The outage ends, for good: model calls work again first, then the shared status is cleared until it stays clear. A call
 * that met the fault just before it ended writes "unavailable" after the first clear (_mark_unavailable in ai_status.py),
 * and nothing would remove that row for 5 minutes, because every caller reads the status before it calls the model.
 */
export async function markAiAvailable() {
  endStagedOutage()
  await withPrisma(async (prisma) => {
    const deadline = Date.now() + 15_000
    await prisma.aiStatus.deleteMany({})
    for (let clearSince = Date.now(); Date.now() - clearSince < STATUS_QUIET_MS; ) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      const { count } = await prisma.aiStatus.deleteMany({ where: { state: 'unavailable' } })
      if (count === 0) continue
      if (Date.now() > deadline) throw new Error('The AI status is still being marked unavailable 15 s after the staged outage ended')
      clearSince = Date.now()
    }
  })
}

/**
 * Checks a route's limit of `limit` calls a minute: the last allowed call passes and takes the last place, and the next is
 * refused with a wait. The counter is set in the database instead of sending `limit` calls, because the limiter counts
 * whole clock minutes (lib/api/rate-limit.ts): calls that ran over into the next minute started from none and were never
 * refused. This minute and the next hold the same count, so the check is the same on both sides of the change. What the
 * accepted call left in its own minute is read back, and only that count is carried to the other minute.
 */
export async function expectMinuteLimit(topicId: string, limiter: string, limit: number, post: () => Promise<APIResponse>) {
  // The first call gives a new account its spend key, which names its counter.
  expect((await post()).status()).toBe(200)
  const key = await withPrisma(async (prisma) => {
    const topic = await prisma.topic.findUniqueOrThrow({ where: { id: topicId }, select: { project: { select: { user: { select: { spendKey: true } } } } } })
    return `${limiter}:${topic.project.user.spendKey}`
  })
  const setCount = (count: number) =>
    withPrisma(async (prisma) => {
      const minute = Math.floor(Date.now() / 60_000) * 60_000
      for (const windowStart of [new Date(minute), new Date(minute + 60_000)]) {
        await prisma.rateLimitHit.upsert({ where: { key_windowStart: { key, windowStart } }, create: { key, windowStart, count }, update: { count } })
      }
    })
  await setCount(limit - 1)
  expect((await post()).status()).toBe(200)
  const counts = await withPrisma((prisma) => prisma.rateLimitHit.findMany({ where: { key, count: { gte: limit - 1 } }, select: { count: true }, orderBy: { count: 'asc' } }))
  expect(counts.map((row) => row.count), `the accepted ${limiter} call is counted once`).toEqual([limit - 1, limit])
  await setCount(counts[1].count)
  const refused = await post()
  expect(refused.status()).toBe(429)
  expect(Number(refused.headers()['retry-after'])).toBeGreaterThan(0)
}
