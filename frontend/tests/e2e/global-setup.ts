import type { FullConfig } from '@playwright/test'
import { withPrisma } from './helpers/db'
import { DEMO_EMAIL, seedDemo } from './helpers/seed-demo'

/** Seeds the demo account and course once per run and hands the ids to the specs. */
export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0].use.baseURL
  if (!baseURL) throw new Error('baseURL is not set')
  const started = Date.now()
  const ids = await seedDemo(baseURL)
  const fault = (process.env.E2E_SEED_FAULTS ?? '').split(' ')[Number(process.env.E2E_WEB_PORT) - 3000]
  if (fault === 'again' || fault === 'redo') {
    const user = { email: DEMO_EMAIL }
    const graded = () => withPrisma((prisma) => prisma.examSubmission.findMany({ where: { user }, select: { id: true, gradedAt: true } }))
    const chat = () => withPrisma((prisma) => prisma.chatMessage.findMany({ where: { role: 'assistant', thread: { user } }, select: { id: true, content: true } }))
    const show = async (when: string) => console.log(`REUSE ${fault} ${when}: exams ${(await graded()).map((e) => `${e.id.slice(0, 8)} ${e.gradedAt ? 'graded' : 'NOT GRADED'}`)}; chat ${(await chat()).map((m) => `${m.id.slice(0, 8)} ${m.content.length} letters`)}`)
    await show('after the first seed')
    if (fault === 'redo') {
      await withPrisma((prisma) => prisma.examSubmission.updateMany({ where: { user }, data: { gradedAt: null } }))
      await withPrisma((prisma) => prisma.chatMessage.updateMany({ where: { role: 'assistant', thread: { user } }, data: { content: '' } }))
      await show('after breaking both')
    }
    const second = await seedDemo(baseURL)
    await show('after the second seed')
    console.log(`REUSE ${fault} the same course: ${JSON.stringify(second) === JSON.stringify(ids)}`)
  }
  console.log(`Seeded the demo course in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  process.env.E2E_DEMO_IDS = JSON.stringify(ids)
}
