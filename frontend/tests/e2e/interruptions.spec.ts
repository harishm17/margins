import { randomUUID } from 'node:crypto'
import { expect, request, test, type Page } from './helpers/page-loads'
import { signIn, signInApi } from './helpers/auth'
import { withPrisma } from './helpers/db'
import { failRequests, reloadNow, swallowResponses } from './helpers/interrupt'
import { addQuizSet, createCourse, reviewItem, seedDueConcept, setZoneCookie, signUpAndIn, ZONE } from './helpers/loop'
import { DEMO_EMAIL, demoIds } from './helpers/seed-demo'
import { clearVoiceSessions, ensureVoiceFixture, VOICE_TEST_EMAIL, type VoiceFixture } from './helpers/voice-fixture'
import { installVoiceStubs } from './helpers/voice-stubs'

// What happens when the student reloads or loses the connection in the middle of a task: the work is still there, or the screen says
// plainly what was lost and offers a way on. Each test reloads at the worst moment and breaks the main request on purpose.
// Add a surface's own "what if this fails" check here, with the helpers in helpers/interrupt.ts.

test.use({ timezoneId: ZONE })

const stamp = Date.now()

// ---------------------------------------------------------------------------------------------------------------------
// Mock exam: an answer survives a reload a moment after it was given, even when the save could not get through.

const examQuestions = (topicId: string) => [
  {
    question_type: 'multiple_choice',
    question_text: 'Which structure does breadth-first search use?',
    options: [
      { id: 'A', text: 'A queue' },
      { id: 'B', text: 'A stack' },
    ],
    correct_answer: 'A',
    explanation: 'It visits nodes in the order they were found.',
    points: 2,
    topic_id: topicId,
    topic_name: 'Graph search',
  },
  {
    question_type: 'multiple_choice',
    question_text: 'Which structure does depth-first search use?',
    options: [
      { id: 'A', text: 'A queue' },
      { id: 'B', text: 'A stack' },
    ],
    correct_answer: 'B',
    explanation: 'It goes as deep as it can first.',
    points: 2,
    topic_id: topicId,
    topic_name: 'Graph search',
  },
]

async function startExam(page: Page, label: string) {
  const { email } = await signUpAndIn(page, label, { own: true })
  const course = await createCourse(page, `${label} ${Date.now()}`, [{ name: 'Graph search' }])
  const exam = await withPrisma((prisma) =>
    prisma.sampleExam.create({
      data: {
        projectId: course.courseId,
        name: 'Sample Exam - 2026-11-20',
        durationMinutes: 30,
        difficultyLevel: 'medium',
        topicsCovered: ['Graph search'],
        questions: examQuestions(course.topics['Graph search']),
      },
      select: { id: true },
    })
  )
  await page.goto(`/courses/${course.courseId}/exams/${exam.id}`)
  await page.getByRole('button', { name: /^(Start exam|Resume)/ }).click()
  await expect(page).toHaveURL(/\/take$/)
  await expect(page.getByRole('heading', { name: /Question 1 of 2/ })).toBeVisible()
  return { email, examId: exam.id }
}

const savedAnswers = (examId: string) =>
  withPrisma(async (prisma) => (await prisma.examSubmission.findFirst({ where: { sampleExamId: examId, status: 'in_progress' } }))?.answers ?? null)

test.describe('mock exam', () => {
  test('with saving blocked, the answer comes back after a reload and reaches the server once the connection does', async ({ page }) => {
    test.setTimeout(120_000)
    const { examId } = await startExam(page, `int-exam-offline-${stamp}`)
    const blocked = await failRequests(page, /\/api\/exams\/[^/]+\/attempt$/, 'PUT')
    await page.getByRole('radio', { name: 'A queue' }).click()
    // The header does not claim "Saved" for a change the server does not have.
    await expect(page.getByTestId('exam-save-status')).toContainText(/Not saved/, { timeout: 15_000 })
    await expect(page.getByTestId('exam-save-status')).not.toHaveText('Saved')
    expect(JSON.stringify(await savedAnswers(examId))).not.toContain('"0"')
    await reloadNow(page)
    await expect(page.getByRole('radio', { name: 'A queue', checked: true })).toBeVisible()

    await blocked.restore()
    await expect(page.getByTestId('exam-save-status')).toHaveText('Saved', { timeout: 30_000 })
    const answers = (await savedAnswers(examId)) as Record<string, unknown> | null
    expect(JSON.stringify(answers)).toContain('"0":"A"')
  })

})

// ---------------------------------------------------------------------------------------------------------------------
// Voice practice: a reload ends the session on the server; the lobby offers it back.

test.describe('voice practice', () => {
  let fixture: VoiceFixture
  test.beforeAll(async ({ baseURL }) => {
    fixture = await ensureVoiceFixture(baseURL ?? 'http://localhost:3000')
  })

  async function typedSession(page: Page) {
    await clearVoiceSessions()
    await signIn(page, VOICE_TEST_EMAIL)
    await installVoiceStubs(page, { recognition: false, synthesis: false })
    await page.goto(`/courses/${fixture.courseId}/review/voice`)
    await expect(page.getByTestId('voice-lobby')).toBeVisible({ timeout: 30_000 })
    const start = page.getByRole('button', { name: /Start (voice practice|sprint)/ })
    await expect(start).toBeEnabled({ timeout: 15_000 })
    await start.click()
    await expect(page.getByTestId('voice-question')).toBeVisible({ timeout: 30_000 })
    await page.getByLabel('Your answer').fill('It maps a key to a bucket with a hash function.')
    await page.getByRole('button', { name: 'Send' }).click()
    await expect(page.getByTestId('voice-evaluation').first()).toBeVisible({ timeout: 30_000 })
    await page.getByLabel('Your answer').fill('An unsent second answer')
    // The snapshot is written a moment after the last change.
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('margins-voice:')).length)).toBe(1)
    await expect
      .poll(() => page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('margins-voice-draft:'))?.[1] ?? ''))
      .toContain('An unsent second answer')
  }

  test('reload mid-practice: the lobby offers to pick up, Continue brings back the lines and the unsent answer', async ({ page }) => {
    test.setTimeout(120_000)
    await typedSession(page)
    await reloadNow(page)
    const card = page.getByTestId('voice-resume')
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect(card).toContainText('Pick up where you left off')
    await expect(card.getByTestId('voice-resume-draft')).toContainText('An unsent second answer')
    await card.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByTestId('voice-session')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByLabel('Your answer')).toHaveValue('An unsent second answer')
    await expect(page.getByTestId('voice-restored')).toContainText('It maps a key to a bucket with a hash function.')
  })

  test('a reload keeps how the student answers: the lobby choice, and a switch to typing during the practice', async ({ page }) => {
    // Production walk 2026-12-03: after a reload the lobby and the continued practice went back to answering out loud.
    test.setTimeout(120_000)
    await clearVoiceSessions()
    await signIn(page, VOICE_TEST_EMAIL)
    await installVoiceStubs(page, { synthesis: false })
    await page.goto(`/courses/${fixture.courseId}/review/voice`)
    await expect(page.getByTestId('voice-lobby')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('radio', { name: 'Type answers instead' }).click()
    await reloadNow(page)
    await expect(page.getByRole('radio', { name: 'Type answers instead' })).toBeChecked({ timeout: 30_000 })

    // Start speaking, then switch to typing mid-practice: that is the choice a continued practice starts with.
    await page.getByRole('radio', { name: 'Speak your answers' }).click()
    const start = page.getByRole('button', { name: /Start (voice practice|sprint)/ })
    await expect(start).toBeEnabled({ timeout: 15_000 })
    await start.click()
    await expect(page.getByTestId('voice-question')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Type instead' }).click()
    await expect(page.getByLabel('Your answer')).toBeVisible()
    await expect
      .poll(() => page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('margins-voice:'))?.[1] ?? ''))
      .toContain('"typed":true')
    await reloadNow(page)
    await page.getByTestId('voice-resume').getByRole('button', { name: 'Continue' }).click({ timeout: 30_000 })
    await expect(page.getByTestId('voice-session')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByLabel('Your answer')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Use microphone' })).toBeVisible()
  })

})

// ---------------------------------------------------------------------------------------------------------------------
// Review: the feedback the student was reading is still there after a reload.

test.describe('review session', () => {
  test('a reload on a miss keeps its feedback, Next goes on, and Previous answer reopens it', async ({ page }) => {
    test.setTimeout(120_000)
    await setZoneCookie(page.context())
    const { email } = await signUpAndIn(page, `int-review-${stamp}`, { own: true })
    const course = await createCourse(page, `Review int ${stamp}`, [{ name: 'Hash tables' }, { name: 'Sorting' }])
    for (const [topicName, conceptName] of [
      ['Hash tables', 'Hashing'],
      ['Sorting', 'Quicksort'],
    ] as const) {
      const topicId = course.topics[topicName]
      const conceptId = await seedDueConcept(email, topicId, conceptName)
      await addQuizSet(topicId, [
        reviewItem(conceptId, `${conceptName} statement 1 holds.`, 'easy'),
        reviewItem(conceptId, `${conceptName} statement 2 holds.`, 'easy'),
        reviewItem(conceptId, `${conceptName} statement 3 holds.`, 'easy'),
      ])
    }
    await page.goto(`/courses/${course.courseId}/review/session`)
    await expect(page.getByRole('heading', { name: /^Question 1 of 2/ })).toBeVisible({ timeout: 60_000 })
    // The size of the commitment is said before the first answer.
    await expect(page.getByTestId('session-entry-note')).toContainText(/About \d+ minutes · 2 questions/)

    await page.getByRole('radio', { name: 'False' }).click()
    await page.getByRole('button', { name: 'Check answer' }).click()
    await expect(page.getByTestId('length-notice')).toBeVisible()
    await reloadNow(page)
    // Same feedback, not the next question.
    await expect(page.getByRole('heading', { name: /^Question 1 of 2/ })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Next question', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Next question', exact: true }).click()
    await expect(page.getByRole('heading', { name: /^Question 2 of 2/ })).toBeVisible()
    await reloadNow(page)
    await expect(page.getByRole('heading', { name: /^Question 2 of 2/ })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Check answer' })).toBeVisible()

    await page.getByRole('button', { name: 'Previous answer' }).click()
    await expect(page.getByRole('heading', { name: /^Question 1 of 2/ })).toBeVisible()
    await expect(page.getByTestId('length-notice')).toBeVisible()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Ask: a send the server took is never shown as unsent, and a failed send says which half failed.

const demoCourse = `/courses/${demoIds().course}`
const composer = (page: Page) => page.getByLabel('Ask about your materials')
const chatUrl = /\/api\/projects\/[^/]+\/chat$/

test.describe('ask', () => {
  test('a question sent just before a reload opens its conversation, never an "unsent" box', async ({ page }) => {
    test.setTimeout(120_000)
    await signIn(page, DEMO_EMAIL)
    await page.goto(`${demoCourse}/ask`, { waitUntil: 'networkidle' })
    await swallowResponses(page, chatUrl, 'POST')
    const question = `What is hashing? ${Date.now()}`
    await composer(page).fill(question)
    await page.keyboard.press('Enter')
    // The server takes the question; the page never hears back.
    await expect.poll(() => withPrisma((prisma) => prisma.chatMessage.count({ where: { content: question } }))).toBe(1)
    await reloadNow(page)
    await expect(page.getByTestId('ask-restored')).toHaveCount(0)
    await expect(page.getByText(question).first()).toBeVisible({ timeout: 30_000 })
    await expect(page).toHaveURL(/[?&]thread=/, { timeout: 30_000 })
    await expect(page.locator("span.sr-only", { hasText: "You:" })).toHaveCount(1)
    await expect(composer(page)).toHaveValue('')
  })

  test('a question that never reached the server comes back as unsent after the grace', async ({ page }) => {
    test.setTimeout(120_000)
    await signIn(page, DEMO_EMAIL)
    await page.goto(`${demoCourse}/ask`, { waitUntil: 'networkidle' })
    await failRequests(page, chatUrl, 'POST')
    const question = `Never sent ${Date.now()}`
    await composer(page).fill(question)
    await page.keyboard.press('Enter')
    await expect(page.getByText("Your question wasn't sent. Check your connection, then try again.")).toBeVisible()
    // Edit question puts the text back without a second copy of the failed turn.
    await page.getByRole('button', { name: 'Edit question' }).click()
    await expect(composer(page)).toHaveValue(question)
    await expect(page.locator('span.sr-only', { hasText: 'You:' })).toHaveCount(0)
  })

  test('the same send twice stores one question', async ({ page }) => {
    test.setTimeout(120_000)
    await signIn(page, DEMO_EMAIL)
    const requestId = randomUUID()
    const question = `Double send ${Date.now()}`
    const send = () => page.request.post(`/api/projects/${demoIds().course}/chat`, { data: { question, clientRequestId: requestId } })
    const first = await send()
    expect(first.ok()).toBe(true)
    await first.text()
    const second = await send()
    expect(second.ok()).toBe(true)
    expect(await second.json()).toMatchObject({ duplicate: true })
    expect(await withPrisma((prisma) => prisma.chatMessage.count({ where: { content: question } }))).toBe(1)
    const lookup = await page.request.get(`/api/projects/${demoIds().course}/chat/threads?requestId=${requestId}`)
    expect((await lookup.json()).thread).toBeTruthy()
  })

})

// The draft API over HTTP with real sessions: round trip, version conflicts, another user's access, validation.
const OTHER_EMAIL = 'drafts-other@example.com'

test('drafts API: round trip, stale version, another user, bad input', async ({ baseURL }) => {
  const topicId = demoIds().topics[0]
  const mine = await request.newContext({ baseURL })
  await signInApi(mine, DEMO_EMAIL)
  const projectId = demoIds().course
  const key = `${topicId}:e2e-${Date.now()}`
  const url = `/api/drafts?surface=recall&key=${encodeURIComponent(key)}`
  const body = (text: string, version: number) => ({ data: { payload: { text, voice: false }, version, projectId, topicId } })

  expect((await (await mine.get(url)).json()).draft).toBeNull()
  const created = await mine.put(url, body('first', 0))
  expect(created.status()).toBe(200)
  expect((await created.json()).draft.version).toBe(1)
  const stale = await mine.put(url, body('from the other tab', 0))
  expect(stale.status()).toBe(409)
  const staleBody = await stale.json()
  expect(staleBody.error.details.code).toBe('STALE_VERSION')
  expect(staleBody.error.details.draft.payload.text).toBe('first')
  const saved = await mine.put(url, body('second', 1))
  expect((await saved.json()).draft.version).toBe(2)
  expect((await (await mine.get(url)).json()).draft.payload).toEqual({ text: 'second', voice: false })

  // Bad input: wrong shape, too large, unknown surface.
  expect((await mine.put(url, { data: { payload: { nope: 1 }, version: 2, projectId, topicId } })).status()).toBe(400)
  expect((await mine.put(url, body('x'.repeat(20_000), 2))).status()).toBe(413)
  expect((await mine.get('/api/drafts?surface=bogus&key=a')).status()).toBe(400)

  // Another signed-in user sees nothing, cannot write into this project, and cannot delete.
  const other = await request.newContext({ baseURL })
  await signInApi(other, OTHER_EMAIL)
  expect((await (await other.get(url)).json()).draft).toBeNull()
  expect((await other.put(url, body('forged', 0))).status()).toBe(404)
  await other.delete(url)
  expect((await (await mine.get(url)).json()).draft.version).toBe(2)

  // Signed out: 401.
  const anon = await request.newContext({ baseURL })
  expect((await anon.get(url)).status()).toBe(401)

  // Cleared: no draft any more, but its number goes on, and a save that was sent before the clear is refused.
  expect(await (await mine.delete(`${url}&through=1`)).json()).toEqual({ ok: true, deleted: false, kept: true, version: 2 })
  expect(await (await mine.delete(`${url}&through=2`)).json()).toEqual({ ok: true, deleted: true, kept: false, version: 3 })
  expect((await mine.delete(url)).status()).toBe(200)
  expect(await (await mine.get(url)).json()).toEqual({ draft: null, version: 3 })
  const late = await mine.put(url, { data: { ...body('late', 0).data, through: 0 } })
  expect((await late.json()).error.details).toEqual({ code: 'STALE_VERSION', draft: null, version: 3 })
  await Promise.all([mine.dispose(), other.dispose(), anon.dispose()])
})
