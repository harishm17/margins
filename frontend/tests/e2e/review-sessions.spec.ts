import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from './helpers/page-loads'
import { markAiAvailable, withPrisma } from './helpers/db'
import { failsInOutage } from './helpers/outage'
import {
  ZONE,
  addQuizSet,
  addMaterial,
  createCourse,
  createEmptyCourse,
  reviewItem,
  seedDueConcept,
  setZoneCookie,
  signUpAndIn,
} from './helpers/loop'
import { chooseConfidence } from './helpers/confidence'

// Review sessions (spec §7.4): today's review draws on the due concepts of every topic, the student sets
// the pace, and nothing that was missed ends the session unretested. Concepts and their items are written
// straight into the database; the AI service is the mock.

test.use({ timezoneId: ZONE })

// Streaming leaves a hidden copy of the page in the DOM for a moment: look at the visible one.
const answer = (page: Page) => page.getByLabel('Your answer').locator('visible=true')

test.describe('review sessions', () => {
  const sessionIdOf = (page: Page) => new URL(page.url()).searchParams.get('session') as string
  const checkTrue = async (page: Page, options: { confidence?: string } = {}) => {
    await page.getByRole('radio', { name: /True/ }).click()
    if (options.confidence) await page.getByRole('radio', { name: options.confidence }).click()
    await page.getByRole('button', { name: 'Check answer' }).click()
  }
  const checkFalse = async (page: Page) => {
    await page.getByRole('radio', { name: /False/ }).click()
    await page.getByRole('button', { name: 'Check answer' }).click()
  }
  const next = (page: Page) => page.getByRole('button', { name: /^(Next question|See session summary|Continue)$/ })

  /** A course with two topics and three due concepts, each with three items to draw on. */
  async function dueCourse(page: Page, label: string) {
    const user = await signUpAndIn(page, label, { own: true })
    const course = await createCourse(page, `Session ${label}`, [{ name: 'Hash tables', minutes: 30 }, { name: 'Sorting', minutes: 30 }])
    const hash = course.topics['Hash tables']
    const sort = course.topics.Sorting
    const hashing = await seedDueConcept(user.email, hash, 'Hashing', { orderIndex: 0 })
    const collisions = await seedDueConcept(user.email, hash, 'Collisions', { orderIndex: 1 })
    const quicksort = await seedDueConcept(user.email, sort, 'Quicksort', { orderIndex: 0 })
    const items = (conceptId: string, name: string) => [
      reviewItem(conceptId, `${name} statement one holds.`, 'easy'),
      reviewItem(conceptId, `${name} statement two holds.`, 'medium'),
      reviewItem(conceptId, `${name} statement three holds.`, 'easy'),
    ]
    await addQuizSet(hash, [...items(hashing, 'Hashing'), ...items(collisions, 'Collisions')])
    await addQuizSet(sort, items(quicksort, 'Quicksort'))
    return { user, course, topics: { hash, sort }, concepts: { hashing, collisions, quicksort } }
  }

  test("today's review mixes topics and writes review evidence", async ({ page, context }) => {
    await setZoneCookie(context)
    const w = await dueCourse(page, 'mix')
    await page.goto(`/courses/${w.course.courseId}/review`)
    // The session is the page's main action; the topic buttons are outlined.
    const start = page.getByRole('link', { name: "Start today's review" })
    await expect(start).toHaveAttribute('href', `/courses/${w.course.courseId}/review/session`)
    await start.click()

    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 3' })).toBeVisible({ timeout: 30_000 })
    const topics = new Set<string>()
    for (let n = 1; n <= 3; n++) {
      await expect(page.getByRole('heading', { level: 1, name: `Question ${n} of 3` })).toBeVisible()
      topics.add((await page.locator('[data-session-context]').innerText()).split(' · ')[0].trim())
      await checkTrue(page, { confidence: n === 1 ? 'Fairly sure' : undefined })
    }
    // Every concept was right the first time: nothing to retest, so the summary follows.
    await expect(page.getByRole('heading', { level: 1, name: 'Review done' })).toBeVisible()
    await expect(page.getByText('You got 3 of 3 questions right.')).toBeVisible()
    expect(topics.size).toBe(2)

    const events = await withPrisma((prisma) =>
      prisma.evidenceEvent.findMany({ where: { user: { email: w.user.email }, sessionKey: `review:${sessionIdOf(page)}` }, orderBy: { createdAt: 'asc' } })
    )
    expect(events).toHaveLength(3)
    expect(events.every((e) => e.source === 'review' && e.assistance === 0 && e.score === 1)).toBe(true)
    expect(new Set(events.map((e) => e.topicId))).toEqual(new Set([w.topics.hash, w.topics.sort]))
    // The confidence tap is on the evidence it belongs to, and the others are blank.
    expect(events.filter((e) => e.confidence !== null)).toHaveLength(1)
    // It is a session, not a quiz attempt (D7).
    expect(await withPrisma((prisma) => prisma.quizAttempt.count({ where: { user: { email: w.user.email } } }))).toBe(0)
    expect(await withPrisma((prisma) => prisma.itemSession.count({ where: { user: { email: w.user.email }, kind: 'review', completedAt: { not: null } } }))).toBe(1)

    // The concepts were answered, so nothing is left to bring back.
    await page.goto(`/courses/${w.course.courseId}/review`)
    await expect(page.getByRole('link', { name: "Start today's review" })).toHaveCount(0)
  })

  test('session ends with retests of misses in a fresh form', async ({ page, context }) => {
    await setZoneCookie(context)
    const w = await dueCourse(page, 'retest')
    await page.goto(`/courses/${w.course.courseId}/review/session`)
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 3' })).toBeVisible({ timeout: 30_000 })

    const seen: string[] = []
    // Miss the first question, answer the other two right.
    await checkFalse(page)
    await expect(page.getByRole('heading', { level: 2, name: /^Not quite/ })).toBeVisible()
    seen.push(await page.getByText(/statement (one|two|three) holds\./).first().innerText())
    await next(page).click()
    for (const n of [2, 3]) {
      await expect(page.getByRole('heading', { level: 1, name: `Question ${n} of 3` })).toBeVisible()
      await checkTrue(page)
    }

    // The session did not end: the miss comes back in a different item on the same concept.
    await expect(page.getByRole('heading', { level: 1, name: 'Question 4 of 4' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Fresh retest')).toBeVisible()
    const retest = await page.getByText(/statement (one|two|three) holds\./).first().innerText()
    expect(retest).not.toBe(seen[0])
    expect(retest.split(' ')[0]).toBe(seen[0].split(' ')[0])
    await checkTrue(page)

    await expect(page.getByRole('heading', { level: 1, name: 'Review done' })).toBeVisible()
    await expect(page.getByText('You got 2 of 3 questions right, then 1 of 1 fresh retest right.')).toBeVisible()
    await expect(page.getByText('Back on track')).toBeVisible()
    const events = await withPrisma((prisma) =>
      prisma.evidenceEvent.findMany({ where: { user: { email: w.user.email }, sessionKey: { startsWith: `review:${sessionIdOf(page)}` }, source: 'review' } })
    )
    expect(events).toHaveLength(4)
    expect(events.filter((e) => e.score === 0)).toHaveLength(1)
    // The retest is its own rating (the miss is not averaged with it).
    expect(events.filter((e) => e.sessionKey.endsWith(':retest'))).toHaveLength(1)
  })

  test('concepts with no fresh item are written by the review-item job and the session fills in', async ({ page, context }) => {
    test.setTimeout(240_000)
    await setZoneCookie(context)
    const user = await signUpAndIn(page, 'job', { own: true })
    const courseId = await createEmptyCourse(page, 'Job course')
    await addMaterial(page, courseId)
    const course = await createCourse(page, 'Job course', [{ name: 'Sorting algorithms', minutes: 30 }], { existingCourseId: courseId })
    const topicId = course.topics['Sorting algorithms']
    const merge = await seedDueConcept(user.email, topicId, 'Merge sort', { orderIndex: 0 })
    const quick = await seedDueConcept(user.email, topicId, 'Quicksort', { orderIndex: 1 })

    // Nothing to serve yet: the session asks for one job for the topic and shows the questions once it is done.
    // The second read of the session fails (the network drops once): polling must go on regardless.
    //
    // The app's own job is held before it is sent (the stack's E2E_HOLD_DIR hook, src/lib/tasks/dispatch.ts), until the two dropped
    // reads have happened. The mock AI service finishes a review-item job in well under a second, so whether the first read found
    // it still being written or already done was a race (the read count below failed about one run in six). The app creates the
    // job and builds the request; the spec reads that request from the hold and then lets it go.
    const holdDir = join(process.env.E2E_RUN_DIR || join(process.cwd(), '..', '.e2e'), 'hold')
    const gate = join(holdDir, 'generate_review_items.hold')
    await mkdir(holdDir, { recursive: true })
    await writeFile(gate, '')
    let reads = 0
    try {
      await page.route(`**/api/review-sessions/*`, async (route) => {
        if (route.request().method() !== 'GET') return route.continue()
        reads += 1
        if (reads === 2 || reads === 3) return route.abort()
        return route.continue()
      })
      await page.goto(`/courses/${courseId}/review/session`)
      // The first read says the questions are being written; the next two fail; the one after that is a read that still works.
      await expect.poll(() => reads, { timeout: 60_000 }).toBeGreaterThanOrEqual(3)
      // The job the app made is waiting to be sent, and the request it built is exactly one topic with the two concepts.
      const held = await withPrisma((prisma) => prisma.processingJob.findMany({ where: { projectId: courseId, jobType: 'generate_review_items' } }))
      expect(held).toHaveLength(1)
      expect(held[0].status).toBe('pending')
      expect(held[0].targetKey).toBe(`review-items:${topicId}`)
      const requestFile = join(holdDir, `${held[0].id}.request.json`)
      await expect.poll(() => readFile(requestFile, 'utf8').then(() => true, () => false), { timeout: 30_000 }).toBe(true)
      const request = JSON.parse(await readFile(requestFile, 'utf8')) as { endpoint: string; payload: { jobId: string; jobType: string; data: { topicId: string; requests: { conceptIds: string[]; mode: string; difficulty: string }[] } } }
      expect(request.endpoint).toBe('/jobs/generate-review-items')
      expect(request.payload.jobId).toBe(held[0].id)
      expect(request.payload.jobType).toBe('generate_review_items')
      expect(request.payload.data.topicId).toBe(topicId)
      expect(request.payload.data.requests.flatMap((r) => r.conceptIds).sort()).toEqual([merge, quick].sort())
      await writeFile(join(holdDir, `${held[0].id}.release`), '')
    } finally {
      await rm(gate, { force: true })
    }
    await expect(page.getByRole('heading', { level: 1, name: /^Question 1 of \d+$/ })).toBeVisible({ timeout: 180_000 })
    expect(reads).toBeGreaterThan(3)
    const jobs = await withPrisma((prisma) => prisma.processingJob.findMany({ where: { projectId: courseId, jobType: 'generate_review_items' } }))
    expect(jobs).toHaveLength(1)
    expect(jobs[0].status).toBe('completed')
    const input = jobs[0].inputData as { topicId: string; requests: { conceptIds: string[] }[] }
    expect(input.topicId).toBe(topicId)
    expect(input.requests.flatMap((r) => r.conceptIds).sort()).toEqual([merge, quick].sort())

    // The items are tagged with the concepts and kept in the topic's review bank, which is not a quiz set.
    const bank = await withPrisma((prisma) => prisma.topicQuiz.findMany({ where: { topicId, kind: 'review_bank' } }))
    expect(bank).toHaveLength(1)
    const stored = bank[0].questions as { concept_ids: string[]; mode: string; difficulty: string }[]
    expect(stored.length).toBeGreaterThanOrEqual(2)
    expect(new Set(stored.map((q) => q.concept_ids[0]))).toEqual(new Set([merge, quick]))
    expect(await withPrisma((prisma) => prisma.topicQuiz.count({ where: { topicId, kind: { in: ['standard', 'retry'] } } }))).toBe(0)
    await page.goto(`/courses/${courseId}/topics/${topicId}?view=quiz`)
    await expect(page.getByRole('combobox', { name: 'Quiz set' })).toHaveCount(0)
  })

  test('concept drill includes weak prerequisite', async ({ page, context }) => {
    await setZoneCookie(context)
    const user = await signUpAndIn(page, 'drill', { own: true })
    const course = await createCourse(page, 'Drill course', [{ name: 'Hash tables', minutes: 30 }, { name: 'Joins', minutes: 30, after: 'Hash tables' }])
    const hashTopic = course.topics['Hash tables']
    const joinTopic = course.topics.Joins
    const hashing = await seedDueConcept(user.email, hashTopic, 'Hashing', { orderIndex: 0 })
    const joins = await seedDueConcept(user.email, joinTopic, 'Hash joins', { orderIndex: 0 })
    await withPrisma((prisma) =>
      prisma.conceptEdge.create({
        data: { projectId: course.courseId, sourceId: hashing, targetId: joins, type: 'prerequisite', weight: 1, confidence: 0.9, origin: 'llm', status: 'confirmed' },
      })
    )
    await addQuizSet(hashTopic, [reviewItem(hashing, 'Hashing maps keys to slots.', 'easy')])
    await addQuizSet(joinTopic, [
      reviewItem(joins, 'A hash join builds a table first.', 'easy'),
      reviewItem(joins, 'A hash join probes with the other input.', 'easy'),
      reviewItem(joins, 'A hash join suits equality conditions.', 'medium', 'composition'),
      reviewItem(joins, 'A hash join can spill to disk.', 'medium', 'composition'),
    ])

    // The entry point the map and "what comes next" link to.
    await page.goto(`/courses/${course.courseId}/review/session?concept=${joins}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 5' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Before this')).toBeVisible()
    await expect(page.locator('[data-session-context]')).toHaveText('Hash tables · Hashing')
    for (let n = 1; n <= 5; n++) {
      await expect(page.getByRole('heading', { level: 1, name: `Question ${n} of 5` })).toBeVisible()
      await checkTrue(page)
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Drill done' })).toBeVisible()
    const events = await withPrisma((prisma) => prisma.evidenceEvent.findMany({ where: { user: { email: user.email }, source: 'drill' } }))
    expect(events).toHaveLength(5)
    expect(new Set(events.map((e) => e.conceptId))).toEqual(new Set([hashing, joins]))
  })

  test.describe('AI down', () => {
  test.afterEach(markAiAvailable)

  test('a failed check because AI is down reaches the shared status and offers to skip', async ({ page, context }) => {
    await setZoneCookie(context)
    // Short answers: the only questions of a review that the model grades.
    const user = await signUpAndIn(page, 'ai-down', { own: true })
    const course = await createCourse(page, 'Session ai-down', [{ name: 'Hash tables', minutes: 30 }])
    const topic = course.topics['Hash tables']
    const concepts = [await seedDueConcept(user.email, topic, 'Hashing', { orderIndex: 0 }), await seedDueConcept(user.email, topic, 'Collisions', { orderIndex: 1 })]
    await addQuizSet(topic, concepts.map((id, n) => ({
      ...reviewItem(id, `Explain idea ${n + 1} in your own words.`),
      question_type: 'short_answer',
      correct_answer: undefined,
      sample_answer: 'A key is sent to a bucket.',
      key_points: ['names the bucket'],
    })))
    await page.goto(`/courses/${course.courseId}/review/session`)
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 2' })).toBeVisible({ timeout: 30_000 })
    await answer(page).fill('A key goes to a bucket.')
    await failsInOutage(page, /^\/api\/review-sessions\/[0-9a-f-]{36}\/answer$/, () => page.getByRole('button', { name: 'Check answer' }).click())
    await expect(page.getByRole('button', { name: 'Skip for now' })).toBeVisible()
    await expect(answer(page)).toHaveValue('A key goes to a bucket.')
  })
  })

  test('Try again after a failed read goes on with the session it made, never a second one', async ({ page, context }) => {
    await setZoneCookie(context)
    const w = await dueCourse(page, 'again')
    let reads = 0
    await page.route(/\/api\/review-sessions\/[0-9a-f-]{36}$/, async (route) => {
      reads += 1
      if (reads === 1) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Something broke' }) })
      return route.continue()
    })
    await page.goto(`/courses/${w.course.courseId}/review/session`)
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 3' })).toBeVisible({ timeout: 30_000 })
    expect(await withPrisma((prisma) => prisma.itemSession.count({ where: { user: { email: w.user.email }, kind: 'review' } }))).toBe(1)
  })

  test('a session address that is not theirs says so and offers no Try again', async ({ page, context }) => {
    await setZoneCookie(context)
    const w = await dueCourse(page, 'gone')
    await page.goto(`/courses/${w.course.courseId}/review/session?session=00000000-0000-4000-8000-000000000000`)
    await expect(page.getByRole('link', { name: 'Back to Review' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0)
  })

  test('when grading is unavailable a question can be skipped for now, and the answer being written survives a reload', async ({ page, context }) => {
    await setZoneCookie(context)
    const w = await dueCourse(page, 'skip')
    await page.goto(`/courses/${w.course.courseId}/review/session`)
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 3' })).toBeVisible({ timeout: 30_000 })
    const first = await page.getByText(/statement (one|two|three) holds\./).first().innerText()

    // The draft (answer and confidence) is kept across a reload.
    await page.getByRole('radio', { name: /False/ }).click()
    // True or false: "Guessing" and "Unsure" both store 0.5, so each must come back as the one tapped.
    await chooseConfidence(page, 'Unsure')
    await page.reload()
    await expect(page.getByRole('radio', { name: /False/ })).toBeChecked()
    await expect(page.getByRole('radio', { name: 'Unsure', checked: true })).toBeVisible()
    await expect(page.getByRole('radio', { name: 'Guessing', checked: true })).toHaveCount(0)
    await chooseConfidence(page, 'Guessing')
    await page.reload()
    await expect(page.getByRole('radio', { name: 'Guessing', checked: true })).toBeVisible()
    await expect(page.getByRole('radio', { name: 'Unsure', checked: true })).toHaveCount(0)
    await chooseConfidence(page, 'Certain')
    await page.reload()
    await expect(page.getByRole('radio', { name: 'Certain', checked: true })).toBeVisible()

    // Grading is down: the check fails, and the question can be put off.
    await page.route('**/api/review-sessions/*/answer', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: 'This answer could not be graded right now. Your answer is still here: try again in a moment.' } }) })
    )
    await page.getByRole('button', { name: 'Check answer' }).click()
    await expect(page.getByText('This answer could not be graded right now')).toBeVisible()
    await page.getByRole('button', { name: 'Skip for now' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Question 1 of 3' })).toBeVisible()
    await expect(page.getByText(first)).toHaveCount(0)
    expect(await withPrisma((prisma) => prisma.evidenceEvent.count({ where: { user: { email: w.user.email }, source: 'review' } }))).toBe(0)

    // The skipped question comes last, and the session still ends only when it is answered.
    await page.unroute('**/api/review-sessions/*/answer')
    for (const n of [1, 2, 3]) {
      await expect(page.getByRole('heading', { level: 1, name: `Question ${n} of 3` })).toBeVisible()
      if (n === 3) await expect(page.getByText(first)).toBeVisible()
      await checkTrue(page)
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Review done' })).toBeVisible()
  })

})
