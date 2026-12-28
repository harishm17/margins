import { expect, type APIResponse } from '@playwright/test'
import { PrismaClient } from '@prisma/client'
import { endStagedOutage, stageOutage } from './outage'

/** The database the stack under test uses. DATABASE_URL must be set: no default, so a spec can never
 * write into somebody else's database by accident. */
export const e2eDatabaseUrl = () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('Set DATABASE_URL to the database of the stack under test')
  return url
}

/** Runs `run` with a Prisma client on the stack's database, and disconnects afterwards. */
export async function withPrisma<T>(run: (prisma: PrismaClient) => Promise<T>): Promise<T> {
  const prisma = new PrismaClient({ datasourceUrl: e2eDatabaseUrl(), log: [] })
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
 * An outage as the whole app meets it: the shared AI status says unavailable and every model call fails. Pair it with
 * `markAiAvailable` in afterEach so no other spec sees it. The calls must fail too: any call that succeeds clears the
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

/** The outage ends: model calls work again first, so none of them can mark the cleared status unavailable once more. */
export async function markAiAvailable() {
  endStagedOutage()
  await withPrisma((prisma) => prisma.aiStatus.deleteMany({}))
}

/**
 * Checks a route's limit of `limit` calls a minute: the last allowed call passes and the next is refused with a wait.
 * The counter is set in the database instead of sending `limit` calls, because the limiter counts whole clock minutes
 * (lib/api/rate-limit.ts): calls that ran over into the next minute started from none and were never refused. This
 * minute and the next hold the same count, so the check is the same on both sides of the change.
 */
export async function expectMinuteLimit(topicId: string, limiter: string, limit: number, post: () => Promise<APIResponse>) {
  // The first call gives a new account its spend key, which names its counter.
  expect((await post()).status()).toBe(200)
  const setCount = (count: number) =>
    withPrisma(async (prisma) => {
      const topic = await prisma.topic.findUniqueOrThrow({ where: { id: topicId }, select: { project: { select: { user: { select: { spendKey: true } } } } } })
      const key = `${limiter}:${topic.project.user.spendKey}`
      const minute = Math.floor(Date.now() / 60_000) * 60_000
      for (const windowStart of [new Date(minute), new Date(minute + 60_000)]) {
        await prisma.rateLimitHit.upsert({ where: { key_windowStart: { key, windowStart } }, create: { key, windowStart, count }, update: { count } })
      }
    })
  await setCount(limit - 1)
  expect((await post()).status()).toBe(200)
  await setCount(limit)
  const refused = await post()
  expect(refused.status()).toBe(429)
  expect(Number(refused.headers()['retry-after'])).toBeGreaterThan(0)
}
