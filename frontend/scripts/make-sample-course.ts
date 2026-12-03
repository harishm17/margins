/**
 * Makes the course the sample bundle is exported from (sample-course/README.md), by using the app as a student would:
 * sign in, create the course, upload the files, confirm the topics found, then open every topic and wait until it is
 * prepared (concepts, warm-up, notes, worked examples, practice and quiz). Nothing is written to the database directly.
 *
 * Run it against a stack whose AI service uses the real model, on a database of its own (the stack sends any pending job
 * in its database):
 *   createdb margins_sample && (DATABASE_URL=... npx prisma migrate deploy)
 *   E2E_LLM_PROVIDER=anthropic E2E_WEB_PORT=3480 E2E_AI_PORT=8480 E2E_RUN_DIR=<dir> DATABASE_URL=... ../scripts/e2e-stack.sh start
 *   cd frontend && DATABASE_URL=... npx tsx scripts/make-sample-course.ts --base http://localhost:3480 \
 *     --name "Cellular Respiration" --category "Book chapters" <file> [<file> ...]
 *
 * Prints the course id for `export-sample-course.ts --project`. It costs what preparing the course's topics costs on the
 * real model (about a dollar a topic), billed to the stack's key.
 */
import path from 'node:path'
import { chromium, type Page } from '@playwright/test'
import { prisma } from '../src/lib/db/prisma'

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback
}

const BASE = option('base', 'http://localhost:3480').replace(/\/$/, '')
const NAME = option('name', 'Sample course')
const CATEGORY = option('category', 'Book chapters')
const EMAIL = option('email', 'sample-course@example.com')
const valued = new Set(['--base', '--name', '--category', '--email'])
const FILES = process.argv.slice(2).filter((arg, at, all) => !arg.startsWith('--') && !valued.has(all[at - 1] ?? '')).map((file) => path.resolve(file))
const CORE = ['section_notes', 'solved_examples', 'interactive_examples', 'topic_quiz']

async function waitFor<T>(what: string, minutes: number, check: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + minutes * 60_000
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  throw new Error(`Gave up waiting for ${what} after ${minutes} min`)
}

/** What a topic still lacks before the export counts it finished (src/lib/sample-course/export.ts). */
async function missing(topicId: string): Promise<string[]> {
  const [content, warmups, concepts] = await Promise.all([
    prisma.topicContent.findMany({ where: { topicId }, select: { contentType: true } }),
    prisma.topicQuiz.count({ where: { topicId, kind: 'warmup' } }),
    prisma.concept.count({ where: { topicId, status: 'active' } }),
  ])
  const types = new Set(content.map((row) => row.contentType))
  return [...CORE.filter((type) => !types.has(type)), ...(warmups ? [] : ['warm-up']), ...(concepts ? [] : ['concepts'])]
}

async function failedJobs(projectId: string): Promise<string[]> {
  const jobs = await prisma.processingJob.findMany({ where: { projectId, status: 'failed' }, select: { jobType: true, errorMessage: true } })
  return jobs.map((job) => `${job.jobType}: ${job.errorMessage ?? ''}`)
}

async function main() {
  if (FILES.length === 0) throw new Error('Name the files to upload')
  const browser = await chromium.launch()
  const context = await browser.newContext({ baseURL: BASE })
  await context.addCookies([{ name: 'margins_tz', value: encodeURIComponent('America/Los_Angeles'), domain: new URL(BASE).hostname, path: '/' }])
  const page: Page = await context.newPage()
  try {
    await page.goto('/login')
    const form = page.getByRole('form', { name: 'Test sign-in' })
    await form.getByLabel('Email').fill(EMAIL)
    await form.getByRole('button', { name: 'Test sign-in' }).click()
    await page.waitForURL(/\/home$/, { timeout: 60_000 })

    await page.goto('/courses/new')
    await page.getByLabel('Course name').fill(NAME)
    await page.getByRole('button', { name: 'Create course' }).click()
    await page.waitForURL(/\/courses\/[0-9a-f-]{36}$/)
    const courseUrl = new URL(page.url()).pathname
    const projectId = courseUrl.split('/').pop()!
    console.log(`course ${projectId}`)

    await page.getByRole('radio', { name: CATEGORY, exact: true }).click()
    // One file at a time, so the files are stamped in the order given.
    for (const file of FILES) {
      await page.getByLabel('Choose files to upload').setInputFiles(file)
      await waitFor(`${path.basename(file)} to arrive`, 2, () =>
        prisma.material.count({ where: { projectId, filename: path.basename(file) } })
      )
    }
    await waitFor('every file to be read', 20, async () => {
      const failed = await failedJobs(projectId)
      if (failed.length) throw new Error(`A job failed: ${failed.join('; ')}`)
      const materials = await prisma.material.findMany({ where: { projectId }, select: { validationStatus: true } })
      if (materials.some((material) => material.validationStatus === 'invalid')) throw new Error('A file was refused')
      return materials.length === FILES.length && (await prisma.topic.count({ where: { projectId } })) > 0
    })

    await page.goto(`${courseUrl}/topics`)
    await page.getByRole('button', { name: 'Confirm topics' }).click()
    await page.waitForURL(`${BASE}${courseUrl}`)

    const topics = await prisma.topic.findMany({ where: { projectId }, orderBy: { orderIndex: 'asc' }, select: { id: true, name: true } })
    console.log(`${topics.length} topics: ${topics.map((topic) => topic.name).join(' | ')}`)
    for (const topic of topics) {
      const started = Date.now()
      await page.goto(`${courseUrl}/topics/${topic.id}`)
      await waitFor(`"${topic.name}" to be prepared`, 15, async () => {
        const failed = await failedJobs(projectId)
        if (failed.length) throw new Error(`A job failed: ${failed.join('; ')}`)
        return (await missing(topic.id)).length === 0
      })
      console.log(`prepared "${topic.name}" in ${Math.round((Date.now() - started) / 1000)} s`)
    }
    console.log(`Done. Export with: npx tsx scripts/export-sample-course.ts --project ${projectId} --id <bundle id> --credit credit.json`)
  } finally {
    await browser.close()
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
