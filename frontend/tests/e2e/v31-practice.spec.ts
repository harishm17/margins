import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from './helpers/page-loads'
import { openMoreHelp, workingBox } from './helpers/practice'
import { expectNoAxeViolations, screenshotIfAsked } from './helpers/axe'
import { withPrisma } from './helpers/db'
import { addContent, createCourse, practiceProblem, setZoneCookie, signUpAndIn, ZONE } from './helpers/loop'

// Help after an attempt in practice and worked examples (spec §18.3, §18.4, §18.6, v3.1 workstream Q): the hint gate,
// "I don't know", the help that stays in view after a miss, the draft of the answer and the working, the next problem that
// follows how the last one went, and a worked example that was viewed in full. The AI service is the mock.
// Set SCREENS_DIR to keep screenshots at both sizes.

test.use({ timezoneId: ZONE })

const DESKTOP = { width: 1440, height: 900 }

const problem = (title: string, difficulty: 'easy' | 'medium' | 'hard', conceptId?: string) => {
  const base = practiceProblem(title)
  return {
    ...base,
    difficulty,
    ...(conceptId ? { concept_ids: [conceptId] } : {}),
    steps: base.steps.map((step) => ({
      ...step,
      hints: ['Look at the number.', 'Squaring is repeated product.', 'n times n.'],
      ...(conceptId ? { concept_ids: [conceptId] } : {}),
    })),
  }
}

const answerBox = (page: Page) => page.getByLabel('Your answer').locator('visible=true')
const check = async (page: Page, value: string) => {
  await answerBox(page).fill(value)
  await page.getByRole('button', { name: 'Check', exact: true }).click()
}
const visible = (page: Page, text: string | RegExp) => page.getByText(text).locator('visible=true')
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).locator('visible=true')

async function open(page: Page, label: string, problems: ReturnType<typeof problem>[] = [problem('Squares', 'medium')], withConcept = false) {
  await setZoneCookie(page.context())
  const { email } = await signUpAndIn(page, label, { own: true })
  await withPrisma((prisma) => prisma.user.update({ where: { email }, data: { seenEffortIntroAt: new Date() } }))
  const course = await createCourse(page, `${label} course`, [{ name: 'Squares' }])
  const topicId = course.topics.Squares
  const conceptId = withConcept
    ? await withPrisma(async (prisma) =>
        (await prisma.concept.create({ data: { projectId: course.courseId, topicId, name: 'Squares', summary: 'Multiplying a number by itself.', kind: 'concept', orderIndex: 0 } })).id
      )
    : undefined
  await addContent(topicId, {
    interactive_examples: conceptId ? problems.map((item) => ({ ...item, concept_ids: [conceptId], steps: item.steps.map((step) => ({ ...step, concept_ids: [conceptId] })) })) : problems,
  })
  const url = `/courses/${course.courseId}/topics/${topicId}?view=practice`
  await page.goto(url)
  await expect(button(page, 'Check')).toBeVisible()
  return { email, course, topicId, conceptId, url }
}

const contentIdOf = (topicId: string) =>
  withPrisma(async (prisma) => (await prisma.topicContent.findUniqueOrThrow({ where: { topicId_contentType: { topicId, contentType: 'interactive_examples' } }, select: { id: true } })).id)

test.describe('practice: help after an attempt', () => {
  test('I don\'t know opens help, counts as the first check, and the missing-is-expected line shows once', async ({ page }) => {
    test.setTimeout(120_000)
    const { email, topicId } = await open(page, 'q-idk', [problem('Squares', 'medium')], true)
    await page.setViewportSize(DESKTOP)
    await button(page, "I don't know").click()
    await expect(visible(page, "You don't know this one yet")).toBeVisible()
    await expect(visible(page, 'Missing a step is part of practice. The next try, or a hint, is where it sticks.')).toBeVisible()
    await expect(button(page, /Show where to look/)).toBeEnabled()
    await openMoreHelp(page)
    await expect(button(page, 'Show answer')).toBeEnabled()
    await expect(button(page, "I don't know")).toHaveCount(0)
    await screenshotIfAsked(page, 'q-practice-idk-1440x900')
    await expectNoAxeViolations(page, 'practice after I do not know, 1440')

    // The server's record: one check, wrong, flagged as an IDK; the step is a failed first try at once (level 1, score 0).
    const contentId = await contentIdOf(topicId)
    await expect
      .poll(async () =>
        withPrisma(async (prisma) => {
          const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
          const state = await prisma.tutorState.findFirst({ where: { userId: user.id, scopeKey: `${contentId}:0:0` } })
          return state ? [state.checks, state.wrongChecks, state.dontKnowAt !== null] : null
        })
      )
      .toEqual([1, 1, true])
    await expect
      .poll(async () =>
        withPrisma(async (prisma) => {
          const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
          const rows = await prisma.evidenceEvent.findMany({ where: { userId: user.id, source: 'practice', itemKey: `practice:${contentId}:0:0` } })
          return rows.map((row) => [row.assistance, row.score, (row.metadata as { idk?: boolean }).idk])
        })
      )
      .toEqual([[1, 0, true]])

    // Try again, then a second miss: the line does not come back the same day.
    await button(page, 'Try again').click()
    await check(page, '5')
    await expect(visible(page, 'Not quite')).toBeVisible()
    await expect(page.getByText('Missing a step is part of practice.')).toHaveCount(0)
  })

  // The verdict sat under the phone's fixed bar, with nothing on the screen to say the check had landed; Next step left the keyboard on the page.
  test('on a phone the result of a check is on screen, and Next step goes to the new step', async ({ page }) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width: 390, height: 664 })
    await open(page, 'q-phone', [{ ...problem('Squares', 'medium'), problem_statement: 'A square has a side of two. '.repeat(24) }])
    /** The text stands clear of the bar with this button. */
    const clearOf = async (text: string, name: string) =>
      expect
        .poll(async () => {
          const [result, bar] = [await visible(page, text).first().boundingBox(), await button(page, name).boundingBox()]
          return !!result && !!bar && result.y > 0 && result.y + result.height <= bar.y
        })
        .toBe(true)
    await check(page, '5')
    await clearOf('Not quite', 'Try again')
    await button(page, 'Try again').click()
    await check(page, '4')
    await clearOf('Correct', 'Next step')
    await button(page, 'Next step').click()
    await expect(visible(page, 'Step 2 of 2')).toBeFocused()
    await clearOf('Step 2 of 2', 'Check')
    await check(page, '9')
    await button(page, 'Finish').click()
    await expect(page.getByRole('heading', { name: 'Problem complete' })).toBeFocused()
  })

  test('a try is a check: after a miss the answer stands until Try again, and only checks are recorded', async ({ page }) => {
    test.setTimeout(180_000)
    // One problem per sequence, so each step's record stands alone.
    const { email, topicId, url } = await open(page, 'q-retry', [problem('Change', 'medium'), problem('Reload', 'medium'), problem('Leave', 'medium')], true)
    const contentId = await contentIdOf(topicId)
    /** What the server holds on a problem's first step: checks, wrong checks, and [help level, score] per evidence row. */
    const record = (index: number) =>
      withPrisma(async (prisma) => {
        const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
        const state = await prisma.tutorState.findFirst({ where: { userId: user.id, scopeKey: `${contentId}:${index}:0` } })
        const events = await prisma.evidenceEvent.findMany({ where: { userId: user.id, itemKey: `practice:${contentId}:${index}:0` }, orderBy: { createdAt: 'asc' } })
        return { checks: state?.checks ?? 0, wrong: state?.wrongChecks ?? 0, evidence: events.map((row) => [row.assistance, row.score]) }
      })
    const openProblem = async (title: string) => {
      await page.getByRole('navigation', { name: 'Problems' }).getByRole('button', { name: new RegExp(title) }).click()
      await expect(button(page, 'Check')).toBeVisible()
    }
    const oneMiss = { checks: 1, wrong: 1, evidence: [] }

    // Miss, change, check: the missed answer cannot be changed in place; Try again empties the box, and the next check is the second try.
    await check(page, '5')
    await expect(visible(page, 'Not quite')).toBeVisible()
    await expect(answerBox(page)).toHaveValue('5')
    await expect(answerBox(page)).not.toBeEditable()
    await expect(button(page, 'Check')).toHaveCount(0)
    await expect.poll(() => record(0)).toEqual(oneMiss)
    await button(page, 'Try again').click()
    await expect(answerBox(page)).toHaveValue('')
    await answerBox(page).fill('4')
    expect(await record(0)).toEqual(oneMiss)
    await page.getByRole('button', { name: 'Check', exact: true }).click()
    await expect(page.getByText('Correct', { exact: true }).locator('visible=true')).toBeVisible()
    await expect.poll(() => record(0)).toEqual({ checks: 2, wrong: 1, evidence: [[0, 0.6]] })

    // Miss, type something else, put the first answer back, reload: still one check, and the same help is open.
    await page.goto(url)
    await openProblem('Reload')
    await check(page, '5')
    await expect(visible(page, 'Not quite')).toBeVisible()
    // A click in the box is Try again.
    await answerBox(page).click()
    await expect(answerBox(page)).toHaveValue('')
    await answerBox(page).fill('6')
    await answerBox(page).fill('5')
    await expect.poll(() => record(1)).toEqual(oneMiss)
    await page.reload()
    await openProblem('Reload')
    await expect(answerBox(page)).toHaveValue('5')
    await expect(button(page, "I don't know")).toHaveCount(0)
    expect(await record(1)).toEqual(oneMiss)

    // Miss, leave: one check.
    await openProblem('Leave')
    await check(page, '5')
    await expect(visible(page, 'Not quite')).toBeVisible()
    await expect.poll(() => record(2)).toEqual(oneMiss)
    await page.goto(url)
    await openProblem('Leave')
    expect(await record(2)).toEqual(oneMiss)
  })

  test('typed working survives a reload in a new context', async ({ page, browser }) => {
    test.setTimeout(120_000)
    const { topicId, url } = await open(page, 'q-draft')
    await answerBox(page).fill('4.0 maybe')
    await (await workingBox(page)).fill('Two times two, so I think four.')
    const contentId = await contentIdOf(topicId)
    await expect
      .poll(async () => (await (await page.request.get(`/api/drafts?surface=practice&key=${contentId}:0:0`)).json()).draft?.payload ?? null, { timeout: 20_000 })
      .toMatchObject({ answer: '4.0 maybe', working: 'Two times two, so I think four.' })
    await expect(visible(page, 'Saved')).toBeVisible()

    // Another browser context with the same sign-in has no sessionStorage cache: the text comes from the server.
    const other = await browser.newContext({ storageState: await page.context().storageState(), timezoneId: ZONE })
    try {
      const second = await other.newPage()
      await setZoneCookie(other)
      await second.goto(url)
      await expect(answerBox(second)).toHaveValue('4.0 maybe')
      await expect(second.getByLabel('Your working (optional)').locator('visible=true')).toHaveValue('Two times two, so I think four.')
      // A right answer ends the draft.
      await answerBox(second).fill('4')
      await second.getByRole('button', { name: 'Check', exact: true }).click()
      await expect(second.getByText('Correct', { exact: true }).locator('visible=true')).toBeVisible()
    } finally {
      await other.close()
    }
    await expect.poll(async () => (await (await page.request.get(`/api/drafts?surface=practice&key=${contentId}:0:0`)).json()).draft, { timeout: 20_000 }).toBeNull()
  })

  test('after a struggle the next problem tries the same idea again, and an example read first leads on to that problem', async ({ page }) => {
    test.setTimeout(200_000)
    // The hard problem is next in order. The easy cubes are tagged with squares as a whole, but their steps practise cubes.
    const squares = randomUUID()
    const cubes = { ...problem('Easy cubes', 'easy', 'cubes'), concept_ids: [squares] }
    const { email, course, topicId, url } = await open(page, 'q-next', [
      problem('Medium squares', 'medium', squares),
      problem('Hard squares', 'hard', squares),
      cubes,
      problem('Easy squares', 'easy', squares),
      problem('More squares', 'easy', squares),
    ])
    await withPrisma((prisma) => prisma.concept.create({ data: { id: squares, projectId: course.courseId, topicId, name: 'Squares', summary: 'Multiplying a number by itself.', kind: 'concept', orderIndex: 0 } }))
    const example = (title: string, conceptId: string) => ({
      title,
      problem_statement: `Work out ${title}.`,
      solution_steps: [1, 2].map((n) => ({ step_number: n, description: `${title}, move ${n}`, work: 'Multiply.', explanation: 'Two equal factors.', concept_ids: [conceptId] })),
      final_answer: 'Done.',
    })
    await addContent(topicId, { solved_examples: [example('a cube', 'cubes'), example('a square', squares)] })
    await page.goto(url)
    await expect(button(page, 'Check')).toBeVisible()
    await page.setViewportSize(DESKTOP)
    // Step one needs the worked example (the mock tutor delivers it), then the student finishes the step.
    await check(page, '5')
    await expect(visible(page, 'Not quite')).toBeVisible()
    await openMoreHelp(page)
    await button(page, /Show me a worked example/).click()
    await expect(page.getByRole('log', { name: 'Tutor conversation' }).locator('visible=true')).toContainText('Worked example')
    await button(page, 'Try again').click()
    await check(page, '4')
    await expect(page.getByText('Correct', { exact: true }).locator('visible=true')).toBeVisible()
    await button(page, 'Next step').click()
    await check(page, '9')
    await button(page, 'Finish').click()
    await expect(visible(page, 'Problem complete')).toBeVisible()
    await expect(visible(page, 'You solved 2 of 2 steps. The next problem tries the same idea again, at an easier level.')).toBeVisible()
    await screenshotIfAsked(page, 'q-practice-complete-easier-1440x900')
    await expectNoAxeViolations(page, 'practice complete, 1440')
    await page.getByTestId('problem-complete').getByRole('button', { name: 'Next problem' }).click()
    await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'Problem 4 of 5' })).toContainText('Easy squares')

    // That goes badly too, and only a problem of the same level is left on the idea: an example is what is recommended first.
    await button(page, "I don't know").click()
    await button(page, 'Try again').click()
    await check(page, '4')
    await button(page, 'Next step').click()
    await check(page, '9')
    await button(page, 'Finish').click()
    await expect(visible(page, 'You solved 2 of 2 steps. The next problem tries the same idea again. One worked through first will help.')).toBeVisible()
    await page.getByRole('link', { name: 'See one worked through first' }).click()

    // The example on squares is the one open, and the idea counts as shown only once both its steps are.
    await expect(page.getByRole('button', { name: /a square/ })).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('button', { name: /a cube/ })).toHaveAttribute('aria-expanded', 'false')
    const shown = () => withPrisma((prisma) => prisma.evidenceEvent.count({ where: { user: { email }, itemKey: { startsWith: 'instruction:worked_example:' } } }))
    const next = button(page, 'Show next step')
    await expect(next).toBeVisible()
    expect(await shown()).toBe(0)
    await next.click()
    // Both steps are on screen, but not yet why they work: the idea counts as shown once those can be read too.
    const guesses = page.getByRole('button', { name: "I don't know" }).locator('visible=true')
    await expect(guesses).toHaveCount(2)
    expect(await shown()).toBe(0)
    await guesses.first().click()
    await expect(guesses).toHaveCount(1)
    await guesses.first().click()
    await expect.poll(shown).toBe(1)

    // The way on is the problem practice had chosen, not the first unfinished one (the hard problem).
    await page.getByRole('button', { name: 'Mark as done' }).click()
    await page.getByRole('link', { name: 'Next: Practice' }).click()
    await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'Problem 5 of 5' })).toContainText('More squares')

    // The idea goes badly a third time and only a harder problem and another idea's easy one at this level are left: that one
    // is offered. Once it is done badly too, nothing left is fit to recommend, and the student chooses from the list.
    const struggleThrough = async () => {
      await button(page, "I don't know").click()
      await button(page, 'Try again').click()
      await check(page, '4')
      await button(page, 'Next step').click()
      await check(page, '9')
      await button(page, 'Finish').click()
      await expect(visible(page, 'Problem complete')).toBeVisible()
    }
    await struggleThrough()
    await page.getByTestId('problem-complete').getByRole('button', { name: 'Next problem' }).click()
    await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'Problem 3 of 5' })).toContainText('Easy cubes')
    await struggleThrough()
    await expect(page.getByText('The problems left are harder').locator('visible=true')).toBeVisible()
    await page.getByRole('link', { name: 'See one worked through first' }).click()
    await page.getByRole('link', { name: 'Next: Practice' }).click()
    await expect(page.getByRole('heading', { name: 'Choose a problem' })).toBeVisible()
    await page.getByRole('navigation', { name: 'Problems' }).getByRole('button', { name: 'Hard squares' }).click()
    await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'Problem 2 of 5' })).toContainText('Hard squares')
  })

  test('a detour whose content could not be written still leads back, and to the list when its problem is gone', async ({ page }) => {
    test.setTimeout(120_000)
    const { email, course, topicId, url } = await open(page, 'q-way-back', [problem('Squares', 'easy'), problem('More squares', 'medium')])
    // Writing the examples failed, so the examples view has nothing of its own to go on from.
    await withPrisma(async (prisma) => {
      const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
      await prisma.processingJob.create({
        data: {
          userId: user.id, projectId: course.courseId, jobType: 'generate_content', status: 'failed', targetKey: `content:${topicId}:solved_examples`,
          inputData: { topicId, contentType: 'solved_examples', preferences: {} }, completedAt: new Date(),
        },
      })
    })
    const wayBack = async (asked: string) => {
      await page.goto(url.replace('view=practice', `view=examples&then=practice&problem=${encodeURIComponent(asked)}`))
      await page.getByTestId('way-back').click()
      await expect(page).toHaveURL(/view=practice/)
    }
    const list = page.getByRole('heading', { name: 'Choose a problem' })
    await wayBack('choose')
    await expect(list).toBeVisible()
    await wayBack('1|More squares')
    await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'Problem 2 of 2' })).toContainText('More squares')
    // Practice is rewritten meanwhile, with a problem of the same title in the same place: it is not the one that was left.
    await addContent(topicId, { interactive_examples: [{ ...problem('Squares', 'easy'), id: 'new-a' }, { ...problem('More squares', 'medium'), id: 'new-b' }] })
    // The page still shows the old one: an answer checked there is refused, and says so.
    await check(page, '5')
    await expect(visible(page, 'This practice changed')).toBeVisible()
    await wayBack('1|More squares')
    await expect(list).toBeVisible()

    // Only a harder problem is left after this one goes badly: the button to the list goes, and the keyboard is on the list.
    await page.getByRole('navigation', { name: 'Problems' }).getByRole('button', { name: /^Problem 1/ }).click()
    await button(page, "I don't know").click()
    await button(page, 'Try again').click()
    await check(page, '4')
    await button(page, 'Next step').click()
    await check(page, '9')
    await button(page, 'Finish').click()
    await button(page, 'Choose a problem').click()
    await expect(list).toBeFocused()
  })

})
