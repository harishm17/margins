import { expect, test, type Page } from './helpers/page-loads'
import { expectNoAxeViolations, screenshotIfAsked } from './helpers/axe'
import { expectMinuteLimit, LIVE_DRAFT, markAiAvailable, withPrisma } from './helpers/db'
import { failsInOutage } from './helpers/outage'
import { addContent, createCourse, setZoneCookie, signUpAndIn, ZONE } from './helpers/loop'

// Recall (spec §5.3): close the book, write what you remember, get it graded claim by claim against the student's own
// pages. The AI service runs on the mock provider: the first claim of a prompt is covered, the second missing, the third
// incorrect, and an answer holding "xyzzy" is one it cannot read. Set SCREENS_DIR to keep screenshots at both sizes.

test.use({ timezoneId: ZONE })

const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844 }

const ANSWER = 'A hash table sends each key to a bucket and keeps a list in the bucket when two keys land together, which is how it avoids losing a key.'
const PROMPT_0 = 'Explain how a hash table handles keys that share a bucket.'

/**
 * Concepts with claims and recall prompts, written straight into the database.
 * Objective 0: Hash function (one claim), Collision (two claims). Objective 1: Load factor (one claim).
 */
async function seedConcepts(email: string, topicId: string, options: { claims?: boolean; prompts?: boolean; recallAt?: boolean } = {}) {
  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const topic = await prisma.topic.findUniqueOrThrow({ where: { id: topicId }, select: { projectId: true } })
    const material = await prisma.material.findFirstOrThrow({ where: { projectId: topic.projectId }, select: { id: true } })
    const specs = [
      { name: 'Hash function', objectives: [0], claims: ['A hash function maps a key to a bucket index.'] },
      { name: 'Collision', objectives: [0], claims: ['A collision is two keys that land in one bucket.', 'Chaining keeps a list of entries per bucket.'] },
      { name: 'Load factor', objectives: [1], claims: ['The load factor is entries divided by buckets.'] },
    ]
    for (const [orderIndex, spec] of specs.entries()) {
      const concept = await prisma.concept.create({
        data: { projectId: topic.projectId, topicId, name: spec.name, summary: `${spec.name}.`, kind: 'concept', orderIndex, objectiveIndexes: spec.objectives },
      })
      if (options.claims === false) continue
      for (const [n, text] of spec.claims.entries()) {
        await prisma.conceptClaim.create({ data: { conceptId: concept.id, text, quote: `Page text for: ${text}`, materialId: material.id, orderIndex: n, pageStart: 4 + orderIndex } })
      }
    }
    await prisma.topic.update({ where: { id: topicId }, data: { evidenceBackfilledAt: new Date() } })
    if (options.prompts !== false) {
      await prisma.topicContent.create({
        data: {
          topicId,
          contentType: 'concept_prompts',
          contentData: {
            focus_questions: [],
            recall_prompts: [
              { objective_index: 0, prompt: PROMPT_0 },
              { objective_index: 1, prompt: 'Explain what the load factor tells you.' },
            ],
          },
        },
      })
    }
    const at = new Date(Date.now() - 3_600_000)
    await prisma.topicProgress.upsert({
      where: { topicId_userId: { topicId, userId: user.id } },
      create: { topicId, userId: user.id, warmupAt: at, readAt: at, ...(options.recallAt ? { recallAt: at } : {}) },
      update: { warmupAt: at, readAt: at, ...(options.recallAt ? { recallAt: at } : {}) },
    })
  })
}

async function world(page: Page, label: string, names = ['Hash tables']) {
  await setZoneCookie(page.context())
  const { email } = await signUpAndIn(page, label, { own: true })
  await withPrisma((prisma) => prisma.user.update({ where: { email }, data: { seenEffortIntroAt: new Date() } }))
  const course = await createCourse(page, `Recall ${Date.now()}`, names.map((name) => ({ name })))
  for (const id of Object.values(course.topics)) await addContent(id, { section_notes: '# Notes\n\nSome notes to read.\n\n## Part\n\nMore.' })
  const topicUrl = (name: string) => `/courses/${course.courseId}/topics/${course.topics[name]}`
  return { email, course, topicUrl, topicId: (name: string) => course.topics[name] }
}

const card = (page: Page, prompt = PROMPT_0) => page.getByRole('region', { name: prompt })
const box = (page: Page, prompt = PROMPT_0) => page.getByRole('textbox', { name: prompt })

async function answer(page: Page, text = ANSWER, prompt = PROMPT_0) {
  await box(page, prompt).fill(text)
  await card(page, prompt).getByRole('button', { name: 'Check', exact: true }).click()
}

test('recall waits for claims', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, course, topicUrl, topicId } = await world(page, 'rc-waits', ['Extracting topic', 'Claimless topic'])

  // Concepts are being extracted: the step says so and offers no text box.
  await seedConcepts(email, topicId('Claimless topic'), { claims: false })
  const jobId = await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const job = await prisma.processingJob.create({
      data: { userId: user.id, projectId: course.courseId, jobType: 'generate_content', status: 'processing', leaseUntil: new Date(Date.now() + 3_600_000), inputData: { topicId: topicId('Extracting topic'), contentType: 'concepts' } },
    })
    return job.id
  })
  await page.goto(`${topicUrl('Extracting topic')}?view=recall`)
  await expect(page.getByRole('heading', { name: 'Getting this topic ready' })).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await screenshotIfAsked(page, 'e4-recall-preparing-1440x900')
  await page.setViewportSize(PHONE)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Getting this topic ready' })).toBeVisible()
  await screenshotIfAsked(page, 'e4-recall-preparing-390x844')
  await expectNoAxeViolations(page, 'recall preparing, 390')

  // The extraction failed and the topic has no concepts: Recall is not offered and its address goes on to practice.
  await withPrisma((prisma) => prisma.processingJob.update({ where: { id: jobId }, data: { status: 'failed' } }))
  await page.goto(`${topicUrl('Extracting topic')}?view=recall`)
  await expect(page).toHaveURL(/view=practice/)

  // Concepts but no claims to grade against: nothing to write an answer to yet.
  await page.goto(`${topicUrl('Claimless topic')}?view=recall`)
  await expect(page.getByRole('heading', { name: "Recall isn't ready yet" })).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
})

test.describe('AI down', () => {
  test.afterEach(markAiAvailable)

test('when grading fails because AI is down, the shared status learns of it and the answer is kept', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-ai-down')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  await expect(box(page)).toBeVisible()
  // AI goes down while the student is writing: the failure is what tells the page.
  await failsInOutage(page, /^\/api\/topics\/[0-9a-f-]{36}\/recall$/, () => answer(page))
  // The button agrees with the banner, and what was written is still there.
  await expect(card(page).getByRole('button', { name: 'Check', exact: true })).toBeDisabled()
  await expect(box(page)).toHaveValue(ANSWER)
})
})

test('a recall answer is graded against the claims, with the student quoted first', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-graded')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)

  // Nothing is graded yet: the question first, the scoring text behind a button, and no card repeating the next step above the work.
  await expect(card(page).getByRole('heading', { name: PROMPT_0 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'How this is scored' })).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('link', { name: 'Skip recall for now' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Next on this topic' })).toHaveCount(0)
  // One prompt is open (the first); each of the others is one labelled row, not another box and another Check button.
  await expect(card(page)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Check', exact: true })).toHaveCount(1)
  for (const prompt of ['Explain what the load factor tells you.', 'Explain this topic in your own words: its main ideas and how they fit together.']) {
    await expect(card(page, prompt)).toHaveCount(0)
    const row = page.getByRole('button', { name: new RegExp(prompt.slice(0, 30)) })
    await expect(row).toContainText('Not answered yet')
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  // The pages are closed: no reader on the step.
  await expect(page.getByRole('region', { name: 'Reading' })).toHaveCount(0)
  await screenshotIfAsked(page, 'e4-recall-prompt-1440x900')
  await expectNoAxeViolations(page, 'recall prompt, 1440')

  await answer(page)
  const feedback = card(page).getByRole('region', { name: 'Feedback on your answer' })
  await expect(feedback).toBeVisible()
  // The text box is gone: a keyboard student lands on the feedback, not on the page.
  await expect(feedback).toBeFocused()
  // In order: what was covered, what is not right (the source's words and page), what was missed, and what happens next.
  await expect(feedback.getByRole('heading')).toHaveText([/covered/, /not right/, /missing/, /What happens now/])
  // The student's answer is on the page once, unedited, with each quote the grader matched marked in place.
  await expect(card(page).getByTestId('recall-submitted')).toContainText('A hash table sends each key (covered)')
  expect(((await card(page).getByTestId('recall-submitted').textContent()) ?? '').replace(/^Your answer: | \((covered|not right)\)/g, '')).toBe(ANSWER)
  await expect(feedback.getByText('Page text for: Chaining keeps a list of entries per bucket.').locator('visible=true')).toBeVisible()
  // What was missed is a pointer, never the claim itself.
  await expect(feedback.getByText(/Look again at p\. 5/).first()).toBeVisible()
  await expect(page.getByText('A collision is two keys that land in one bucket.')).toHaveCount(0)
  // One clear next step: the topic's next activity is the primary button, and "Show me what I missed" is the quiet choice.
  // The answer held a wrong idea and failed the concept, so the topic's next activity is to read about it first (spec 18.5); the
  // drill that pairs it with its confusable comes after the instruction.
  // The first answer counts the topic as recalled, but the step is not finished: the page says how far it is and keeps
  // the other prompts as the thing to do, with moving on as the quiet choice (not the primary button).
  await expect(page.getByTestId('recall-progress')).toHaveText(/^Idea 1 of 3/)
  await expect(page.getByRole('link', { name: 'Go to Practice' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Read that part again' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Next on this topic' })).toHaveCount(0)
  // The feedback ends in one primary step, the next prompt; answering this one again is the quiet link beside it, and the
  // way on to Practice is the secondary button until every prompt has an answer.
  await expect(card(page).getByRole('button', { name: 'Next idea' })).toBeVisible()
  await expect(card(page).getByRole('button', { name: 'Answer again' })).toBeVisible()
  await card(page).getByRole('button', { name: 'Next idea' }).click()
  await expect(box(page, 'Explain what the load factor tells you.')).toBeFocused()
  // The answered question is a row now, with how it went.
  await expect(page.getByRole('button', { name: new RegExp(PROMPT_0.slice(0, 30)) })).toContainText('Look again')
  await expect(page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Recall/ }).getByRole('img', { name: 'Completed' })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Recall/ })).toContainText(/1\/\d+/)
  await screenshotIfAsked(page, 'e4-recall-graded-1440x900')
  await expectNoAxeViolations(page, 'recall graded, 1440')

  // The step is done: the path ticks Recall, and the answer is stored with level-0 model evidence.
  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const progress = await prisma.topicProgress.findUniqueOrThrow({ where: { topicId_userId: { topicId: topicId('Hash tables'), userId: user.id } } })
    expect(progress.recallAt).not.toBeNull()
    const events = await prisma.evidenceEvent.findMany({ where: { userId: user.id, source: 'recall' } })
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.assistance === 0 && e.gradedBy === 'model')).toBeTruthy()
  })

  // After a reload the step opens on the next question, and the answer is a row away.
  await page.reload()
  await expect(box(page, 'Explain what the load factor tells you.')).toBeVisible()
  await page.getByRole('button', { name: new RegExp(PROMPT_0.slice(0, 30)) }).click()
  await expect(card(page).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Recall/ })).toContainText(/1\/\d+/)
})

test('an answer being checked survives going to another idea, and is sent once', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-switch')
  await seedConcepts(email, topicId('Hash tables'))
  const PROMPT_1 = 'Explain what the load factor tells you.'
  let sent = 0
  let fail = true
  let letGo = () => {}
  await page.route(/\/api\/topics\/[0-9a-f-]{36}\/recall$/, async (route) => {
    sent += 1
    await new Promise<void>((resolve) => (letGo = resolve))
    if (fail) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL', message: 'Your answer could not be graded' } }) })
    return route.continue()
  })
  const row = (prompt: string) => page.getByRole('region', { name: 'The other ideas' }).getByRole('button', { name: prompt })
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)

  // The check fails while another idea is open: the error and the text are there on return.
  await answer(page)
  await row(PROMPT_1).click()
  await expect(row(PROMPT_0)).toContainText('Checking')
  await row(PROMPT_0).click()
  await expect(card(page).getByRole('button', { name: "I don't remember" })).toBeDisabled()
  await row(PROMPT_1).click()
  letGo()
  await expect(row(PROMPT_0)).toContainText('Not checked yet')
  await row(PROMPT_0).click()
  await expect(card(page).getByText('Your answer is still here.')).toBeVisible()
  await expect(box(page)).toHaveValue(ANSWER)

  // It is graded while another idea is open: the feedback is there on return, and the text is no longer a draft.
  fail = false
  await card(page).getByRole('button', { name: 'Check', exact: true }).click()
  await row(PROMPT_1).click()
  letGo()
  await expect(row(PROMPT_0)).toContainText('Look again', { timeout: 30_000 })
  await row(PROMPT_0).click()
  await expect(card(page).getByTestId('recall-submitted')).toContainText('A hash table sends each key')
  await expect(card(page).getByRole('textbox')).toHaveCount(0)
  expect(sent).toBe(2)
  const draft = async () => (await (await page.request.get(`/api/drafts?surface=recall&key=${topicId('Hash tables')}:o0`)).json()).draft
  await expect.poll(draft).toBeNull()

  // The page is left while an answer is being checked: once it is graded, its text does not come back as unsent.
  await row(PROMPT_1).click()
  await answer(page, 'Entries divided by buckets.', PROMPT_1)
  await page.getByRole('link', { name: 'Topics', exact: true }).first().click()
  await expect(page.getByRole('heading', { level: 1, name: 'Topics' })).toBeVisible()
  letGo()
  await expect.poll(() => withPrisma((prisma) => prisma.recallAttempt.count({ where: { topicId: topicId('Hash tables') } }))).toBe(2)
  await expect.poll(() => withPrisma((prisma) => prisma.studyDraft.count({ where: { topicId: topicId('Hash tables'), ...LIVE_DRAFT } }))).toBe(0)

  // Back before the reply: the check is still on its way, and what is added meanwhile is kept when the answer is graded.
  const PROMPT_2 = 'Explain this topic in your own words: its main ideas and how they fit together.'
  const MORE = `${ANSWER} It also grows when it gets full.`
  const saved = () => withPrisma(async (prisma) => (await prisma.studyDraft.findFirst({ where: { topicId: topicId('Hash tables'), ...LIVE_DRAFT } }))?.payload ?? null)
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  await answer(page, ANSWER, PROMPT_2)
  await expect.poll(() => sent).toBe(4)
  await page.getByRole('link', { name: 'Topics', exact: true }).first().click()
  await expect(page.getByRole('heading', { level: 1, name: 'Topics' })).toBeVisible()
  await page.goBack()
  await expect(card(page, PROMPT_2).getByRole('button', { name: "I don't remember" })).toBeDisabled()
  await expect(box(page, PROMPT_2)).toHaveValue(ANSWER)
  await box(page, PROMPT_2).fill(MORE)
  await expect.poll(saved).toMatchObject({ text: MORE })
  letGo()
  await expect(card(page, PROMPT_2).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible({ timeout: 30_000 })
  await expect(card(page, PROMPT_2).getByTestId('recall-submitted')).not.toContainText('grows')
  await card(page, PROMPT_2).getByRole('button', { name: 'Answer again' }).click()
  await expect(box(page, PROMPT_2)).toHaveValue(MORE)
  expect(sent).toBe(4)

  // The same with newer text from another device, whether the student is back or not.
  const key = `/api/drafts?surface=recall&key=${topicId('Hash tables')}:all`
  for (const back of [false, true]) {
    await card(page, PROMPT_2).getByRole('button', { name: 'Check', exact: true }).click()
    await expect.poll(() => sent).toBe(back ? 6 : 5)
    await page.getByRole('link', { name: 'Topics', exact: true }).first().click()
    await expect(page.getByRole('heading', { level: 1, name: 'Topics' })).toBeVisible()
    if (back) await page.goBack()
    if (back) {
      await expect(row(PROMPT_2)).toContainText('Checking')
      await row(PROMPT_2).click()
      await expect(card(page, PROMPT_2).getByRole('button', { name: "I don't remember" })).toBeDisabled()
    }
    const text = `Written on the phone, ${back}.`
    const { draft } = await (await page.request.get(key)).json()
    const projectId = await withPrisma(async (prisma) => (await prisma.topic.findUniqueOrThrow({ where: { id: topicId('Hash tables') } })).projectId)
    expect((await page.request.put(key, { data: { payload: { text, voice: false }, version: draft.version, projectId, topicId: topicId('Hash tables') } })).status()).toBe(200)
    const attempts = () => withPrisma((prisma) => prisma.recallAttempt.count({ where: { topicId: topicId('Hash tables') } }))
    const before = await attempts()
    letGo()
    await expect.poll(attempts).toBe(before + 1)
    await page.waitForLoadState('networkidle')
    expect(await saved()).toMatchObject({ text })
    if (!back) {
      await page.goto(`${topicUrl('Hash tables')}?view=recall`)
      await row(PROMPT_2).click()
      await card(page, PROMPT_2).getByRole('button', { name: 'Answer again' }).click()
      await expect(box(page, PROMPT_2)).toHaveValue(text)
    }
  }
})

/** On a slow connection a box is on screen before its code: holds the code back until the returned function is called. */
async function holdCode(page: Page): Promise<() => void> {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/_next/static/**/*.js', async (route) => {
    await released
    await route.continue()
  })
  return release
}

test('an answer typed before the page is ready is kept, with a word still being composed', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-early')
  await seedConcepts(email, topicId('Hash tables'))
  const release = await holdCode(page)
  await page.goto(`${topicUrl('Hash tables')}?view=recall`, { waitUntil: 'commit' })
  // The last word is still being composed, as in Japanese input, when the code arrives.
  await box(page).pressSequentially(`${ANSWER} `)
  const keyboard = await page.context().newCDPSession(page)
  await keyboard.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 })
  await box(page).evaluate((element) => element.addEventListener('compositionend', () => (element.dataset.ended = '')))
  release()
  const check = card(page).getByRole('button', { name: 'Check', exact: true })
  await expect(check).toBeEnabled()
  await expect(box(page)).not.toHaveAttribute('data-ended')
  await keyboard.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 })
  await keyboard.send('Input.insertText', { text: 'にほん' })
  await expect(box(page)).toHaveValue(`${ANSWER} にほん`)
  // What was typed can still be taken back, and brought back.
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await expect(box(page)).toHaveValue('')
  await page.keyboard.press('Control+Shift+z')
  await page.keyboard.press('Control+Shift+z')
  await expect(box(page)).toHaveValue(`${ANSWER} にほん`)
  await check.click()
  await expect(card(page).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
})

test('recall is shown finished only when every prompt has an answer', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-all')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  const prompts = ['Explain how a hash table handles keys that share a bucket.', 'Explain what the load factor tells you.', 'Explain this topic in your own words: its main ideas and how they fit together.']
  const path = page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Recall/ })
  for (const [index, prompt] of prompts.entries()) {
    await answer(page, ANSWER, prompt)
    await expect(card(page, prompt).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
    if (index < prompts.length - 1) {
      await expect(path.getByRole('img', { name: 'Completed' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Next idea' }).click()
    }
  }
  // The last prompt answered: the step ticks, and the way on is the primary button.
  await expect(path.getByRole('img', { name: 'Completed' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Read the explanation of your gaps' })).toBeVisible()
})

test('show me what I missed records level 3', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-reveal')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  await answer(page)
  const feedback = card(page).getByRole('region', { name: 'Feedback on your answer' })
  await expect(feedback).toBeVisible()

  // Help on request: "Show me what I missed" is behind "More help".
  await feedback.getByRole('button', { name: 'More help' }).click()
  await feedback.getByRole('button', { name: 'Show me what I missed' }).click()
  await expect(feedback.getByRole('heading', { name: 'What your pages say' })).toBeVisible()
  await expect(feedback.getByText('Chaining keeps a list of entries per bucket.', { exact: true })).toBeVisible()
  await expect(feedback.getByRole('button', { name: 'Show me what I missed' })).toHaveCount(0)
  await screenshotIfAsked(page, 'e4-recall-revealed-1440x900')
  await expectNoAxeViolations(page, 'recall revealed, 1440')

  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const level3 = await prisma.evidenceEvent.findMany({ where: { userId: user.id, source: 'recall', assistance: 3 }, include: { concept: { select: { name: true } } } })
    // Collision (a claim missing and one wrong); Hash function was covered.
    expect(level3.map((e) => e.concept.name)).toEqual(['Collision'])
  })

  // It stays revealed after a reload, without a second record.
  await page.reload()
  await page.getByRole('button', { name: new RegExp(PROMPT_0.slice(0, 30)) }).click()
  await expect(card(page).getByRole('heading', { name: 'What your pages say' })).toBeVisible()
  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    expect(await prisma.evidenceEvent.count({ where: { userId: user.id, source: 'recall', assistance: 3 } })).toBe(1)
  })
})

test('an unclear answer gets one question back and is not marked', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-abstain')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)

  // Too short to judge: the app asks without calling the model.
  await answer(page, 'buckets')
  await expect(card(page).getByText('Can you say more about what you remember, in a sentence or two?')).toBeVisible()
  await expect(box(page)).toHaveValue('buckets')

  // Words the model could not read (here, the mock's marker): its question comes back, and the text stays.
  await answer(page, 'the table xyzzy plugh the bucket maybe something')
  await expect(card(page).getByText('Which part of the topic do you mean?')).toBeVisible()
  await expect(box(page)).toHaveValue('the table xyzzy plugh the bucket maybe something')
  await expect(card(page).getByRole('region', { name: 'Feedback on your answer' })).toHaveCount(0)
  await screenshotIfAsked(page, 'e4-recall-clarify-1440x900')
  await expectNoAxeViolations(page, 'recall clarifying question, 1440')

  // Nothing was marked or stored, and Recall is not ticked.
  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    expect(await prisma.recallAttempt.count({ where: { userId: user.id } })).toBe(0)
    expect(await prisma.evidenceEvent.count({ where: { userId: user.id, source: 'recall' } })).toBe(0)
    expect(await prisma.topicProgress.count({ where: { userId: user.id, recallAt: { not: null } } })).toBe(0)
  })

  // A better answer is graded.
  await answer(page)
  await expect(card(page).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
})

test('opening reader during recall abandons level 0', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-abandon')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  await expect(box(page)).toBeVisible()

  // Open the reading while the card is open, then come back and answer.
  await page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Read/ }).click()
  await expect(page).toHaveURL(/view=read/)
  await page.getByRole('navigation', { name: 'Topic path' }).getByRole('link', { name: /Recall/ }).click()
  await expect(page).toHaveURL(/view=recall/)
  await expect(card(page).getByText("You opened the reading while this was open, so this answer won't count toward your score.")).toBeVisible()
  await screenshotIfAsked(page, 'e4-recall-abandoned-1440x900')

  const posted = page.waitForRequest((request) => request.url().includes('/recall') && request.method() === 'POST')
  await answer(page)
  expect((await posted).postDataJSON()).toMatchObject({ kind: 'recall', objectiveIndex: 0, abandoned: true })
  await expect(card(page).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
  await expect(card(page).getByText("This answer didn't count toward your score, because the reading was open.")).toBeVisible()

  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const events = await prisma.evidenceEvent.findMany({ where: { userId: user.id, source: 'recall' } })
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.assistance === 2)).toBeTruthy()
  })
})

test('recall is limited to 10 a minute', async ({ page }) => {
  const { email, topicUrl, topicId } = await world(page, 'rc-limit')
  await seedConcepts(email, topicId('Hash tables'))
  await page.goto(`${topicUrl('Hash tables')}?view=recall`)
  const post = () => page.request.post(`/api/topics/${topicId('Hash tables')}/recall`, { data: { kind: 'recall', objectiveIndex: 0, answer: 'idk' } })
  await expectMinuteLimit(topicId('Hash tables'), 'recall', 10, post)
})

test('teach-back of one concept grades that concept', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, topicUrl, topicId } = await world(page, 'rc-teach')
  await seedConcepts(email, topicId('Hash tables'), { recallAt: true })
  const conceptId = await withPrisma(async (prisma) => (await prisma.concept.findFirstOrThrow({ where: { topicId: topicId('Hash tables'), name: 'Collision' }, select: { id: true } })).id)
  await page.goto(`${topicUrl('Hash tables')}?view=recall&mode=teach_back&concept=${conceptId}`)
  const prompt = 'Explain "Collision" in your own words, as if you were teaching it to a classmate.'
  await expect(card(page, prompt)).toBeVisible()
  await screenshotIfAsked(page, 'e4-teach-back-1440x900')
  await answer(page, ANSWER, prompt)
  await expect(card(page, prompt).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible()
  await withPrisma(async (prisma) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const events = await prisma.evidenceEvent.findMany({ where: { userId: user.id, source: 'teach_back' } })
    expect(events.map((e) => e.conceptId)).toEqual([conceptId])
    expect(events[0].assistance).toBe(0)
  })
})

test('what is typed before the page is ready is saved as a draft, without another key', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  const { email, course, topicUrl, topicId } = await world(page, 'rc-early-draft')
  await seedConcepts(email, topicId('Hash tables'))
  const askUrl = `/courses/${course.courseId}/ask`
  const question = page.getByRole('textbox', { name: 'Ask about your materials' })
  const places = [
    { surface: 'recall', url: `${topicUrl('Hash tables')}?view=recall`, field: box(page), text: ANSWER },
    { surface: 'ask', url: askUrl, field: question, text: 'Why keep a list in each bucket?' },
    // The box arrives with a question in it, and React writes that back as it takes the box over.
    { surface: 'ask', url: `${askUrl}?q=${encodeURIComponent('Why chain?')}`, field: question, text: 'Why chain? And why not probe?', arrives: 'Why chain?' },
  ]
  for (const { surface, url, field, text, arrives = '' } of places) {
    const release = await holdCode(page)
    await page.goto(url, { waitUntil: 'commit' })
    await expect(field).toHaveValue(arrives)
    await field.press('End')
    await field.pressSequentially(text.slice(arrives.length))
    release()
    await expect
      .poll(() => withPrisma(async (prisma) => (await prisma.studyDraft.findFirst({ where: { surface, project: { id: course.courseId }, ...LIVE_DRAFT }, orderBy: { updatedAt: 'desc' } }))?.payload), { message: `${url}: the draft` })
      .toMatchObject({ text })
    await expect(field).toHaveValue(text)
    await page.unroute('**/_next/static/**/*.js')
    // A visit without the link's question, so the text can only come from the draft.
    await page.goto(url.split('?q=')[0])
    await expect(field).toHaveValue(text)
  }
})
