import type { Locator } from '@playwright/test'
import { test, expect } from './harness/fixtures'
import { NotExercised } from './harness/checks'
import { nextChoiceStep, openChoiceStep, openOnWarmup, readyCourse, startStudying, takeQuiz, takeWarmup } from './harness/course'
import { expectNone, ideaNames, textProblems, watchBusyButtons } from './harness/page-checks'
import { disagreements, percentShown, readSurfaces } from './harness/surfaces'

// WF2: the first topic. Open a new topic, wait for it, warm-up, read with a quick check and a margin note, recall,
// practice with help, a wrong try and a worked example, the examples page, quiz, results.

test('WF2 first topic: warm-up, reading, recall, practice, quiz', async ({ page, checks }) => {
  const blankBusy = await watchBusyButtons(page)
  const { courseUrl } = await readyCourse(page, 'WF2')
  await startStudying(page, courseUrl)
  const topicUrl = new URL(page.url()).pathname
  const topic = (await page.getByRole('heading', { level: 1 }).innerText()).trim()

  /** After a step: every surface that shows the topic says the same next step, progress and minutes. */
  async function sameEverywhere(stage: string, { enoughEvidence }: { enoughEvidence: boolean }) {
    const readings = await readSurfaces(page, { courseUrl, topicUrl, topic })
    console.log(stage, JSON.stringify(readings))
    await checks.check(`WF2.${stage}.same-next-step`, `after the ${stage}, every surface names the same next step (SW9)`, () =>
      expectNone(disagreements(readings, 'next'), 'next step')
    )
    await checks.check(`WF2.${stage}.same-progress`, `after the ${stage}, every surface shows the same topic progress (SW11)`, () =>
      expectNone(disagreements(readings, 'mastery'), 'topic progress')
    )
    if (!enoughEvidence) {
      await checks.check(`WF2.${stage}.no-percent-yet`, `after the ${stage}, too few answers count for a percent: "Just started" (SW11)`, () =>
        expectNone(percentShown(readings), 'a percent shown')
      )
    }
    await checks.check(`WF2.${stage}.same-minutes`, `after the ${stage}, every surface gives the same minutes for the topic (G5)`, () =>
      expectNone(disagreements(readings, 'minutes'), 'minutes')
    )
  }

  // SW2 and SW3 are judged on every screen the student reads; the checks run once, at the end.
  let ideas: string[] = []
  const unrendered = new Set<string>()
  const misused = new Set<string>()
  async function look(where: string) {
    const found = await textProblems(page, where, ideas)
    found.unrendered.forEach((problem) => unrendered.add(problem))
    found.concepts.forEach((problem) => misused.add(problem))
  }

  await test.step('warm-up', async () => {
    await openOnWarmup(page, topicUrl)
    await takeWarmup(page, (question) => look(`warm-up question ${question}`))
    ideas = await (async () => {
      const results = page.url()
      await look('warm-up results')
      const names = await ideaNames(page, courseUrl)
      await page.goto(results)
      return names
    })()
    await look('warm-up results')
  })
  await sameEverywhere('warm-up', { enoughEvidence: false })

  await test.step('reading: a quick check and a margin note', async () => {
    await page.goto(`${topicUrl}?view=read`)
    await expect(page.getByRole('button', { name: "I've read it" })).toBeVisible({ timeout: 4 * 60_000 })
    const check = page.getByRole('group', { name: 'Quick check (optional)' }).first()
    await check.getByRole('textbox').fill('Each input has a set of acceptable answers, and a rule can test an answer without writing the whole set out.')
    await check.getByRole('button', { name: 'Show the source' }).click()
    await check.getByRole('group', { name: 'How did you do?' }).getByRole('button', { name: 'Got it' }).click()
    await page.getByRole('button', { name: 'Add a note on passage 2' }).click()
    await page.getByRole('textbox', { name: 'Your note on passage 2' }).fill('Come back to this part before the quiz.')
    await page.getByRole('button', { name: 'Save note' }).click()
    await look('reading')
    await page.reload()
    // The note is still there after a reload.
    await expect(page.getByText('Come back to this part before the quiz.').filter({ visible: true }).first()).toBeVisible()
    await page.getByRole('button', { name: "I've read it" }).click()
    await expect(page.getByText("You've read this topic.")).toBeVisible()
  })
  await sameEverywhere('reading', { enoughEvidence: false })

  await test.step('recall: one written answer, one "I don\'t remember"', async () => {
    await page.goto(`${topicUrl}?view=recall`)
    // The prompts are the list's own items (feedback has lists of its own).
    const prompts = page.getByRole('region', { name: 'Close the book and say what you remember' }).getByRole('list').first().locator(':scope > li')
    await expect(prompts.first().getByRole('textbox')).toBeVisible({ timeout: 4 * 60_000 })
    await prompts.first().getByRole('textbox').fill(
      'A problem says which answers are acceptable for each input, usually by a rule the answers must meet rather than a full list. A general problem allows inputs of any size, not just one small case.'
    )
    // The student opens the next prompt while the first is still being checked: its answer is held until then.
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/api/topics/*/recall', async (route) => (await held, route.continue()), { times: 1 })
    await prompts.first().getByRole('button', { name: 'Check my answer' }).click()
    const checking = prompts.first().getByRole('button', { name: 'Check my answer' })
    await expect(checking).toHaveAttribute('aria-busy', 'true')
    await expect(checking).toBeDisabled()
    await prompts.nth(1).getByRole('button', { name: /Not answered yet$/ }).click()
    const graded = page.waitForResponse((response) => response.url().includes('/recall') && response.request().method() === 'POST')
    release()
    await graded
    await checks.check('WF2.recall-check-kept', "a check's feedback shows when it lands after the student opened another prompt (SW10)", () =>
      expect(prompts.first().getByRole('region', { name: 'Feedback on your answer' })).toBeVisible({ timeout: 5000 })
    )
    await look('recall feedback')
    await prompts.nth(1).getByRole('button', { name: "I don't remember" }).click()
    await expect(prompts.nth(1).getByRole('region', { name: 'Feedback on your answer' })).toBeVisible({ timeout: 2 * 60_000 })
    await look('recall feedback')
  })
  await sameEverywhere('recall', { enoughEvidence: false })

  await test.step('practice: help, a wrong try, then a worked example', async () => {
    // Which kinds of step a practice set has is the model's choice: a set with no step with answer options leaves this
    // check, and the help flow that needs one, not exercised (counted, and allowed in not-exercised.ts).
    const found: { step?: Locator } = {}
    await checks.check('WF2.choice-check-reason', 'a Check waiting on a step with answer options asks to pick one, not to type (SW1)', async () => {
      found.step = await openChoiceStep(page, topicUrl)
      await look('practice')
      await expect(found.step.getByRole('button', { name: 'Check', exact: true })).toHaveAccessibleDescription('Pick an answer first.', { timeout: 1000 })
    })
    let step = found.step
    if (!step) {
      checks.skipped('WF2.practice-help-flow', 'help, a wrong try, then a worked example on a step with answer options', 'the practice set had no step with answer options')
    } else {
      await step.getByRole('button', { name: 'Get help' }).click()
      await step.getByRole('button', { name: /^Show where to look/ }).click()
      await look('practice hint')
      // A wrong try. Which option is right is the model's choice, so a pick that turns out right moves on to the next step
      // with options and picks again, another option.
      for (let pick = 1; ; pick++) {
        const options = step.getByRole('radio')
        await options.nth(pick % (await options.count())).click()
        await step.getByRole('button', { name: 'Check', exact: true }).click()
        // A miss is a warning (role alert); a right answer is a status titled "Correct".
        const right = step.getByRole('status').filter({ hasText: /^Correct/ })
        await expect(step.getByRole('alert').or(right).first()).toBeVisible()
        if (!(await right.count())) break
        if (pick === 4) {
          step = undefined
          break
        }
        try {
          step = await nextChoiceStep(page, topicUrl)
        } catch (error) {
          if (!(error instanceof NotExercised)) throw error
          step = undefined
          break
        }
      }
      if (!step) {
        checks.skipped('WF2.practice-help-flow', 'help, a wrong try, then a worked example on a step with answer options', 'every pick was right, or no step with answer options was left: no wrong try to get help after')
      } else {
        await expect(step.getByRole('alert')).toContainText('Not quite')
        await step.getByRole('button', { name: /^Show me a worked example/ }).click()
        await expect(step.getByText('Worked example', { exact: true })).toBeVisible({ timeout: 2 * 60_000 })
        await look('practice worked example')
      }
    }
  })

  await test.step('the examples page', async () => {
    await page.goto(`${topicUrl}?view=examples`)
    await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible({ timeout: 4 * 60_000 })
    await look('examples')
  })

  await test.step('quiz: every question type, one "I don\'t know", then the results', async () => {
    await takeQuiz(page, topicUrl, (question) => look(`quiz question ${question}`))
    await look('quiz results')
  })
  await sameEverywhere('quiz', { enoughEvidence: true })

  await checks.check('WF2.maths-renders', 'model-written text renders on every screen: no raw maths, markdown or run-together lists (SW2)', () =>
    expectNone([...unrendered], 'unrendered')
  )
  await checks.check('WF2.concept-sentences', 'idea names read right in every sentence (SW3)', () => expectNone([...misused], 'idea names'))
  await checks.check('WF2.no-blank-busy-button', 'no button went blank while busy, anywhere in the workflow (SW1)', () =>
    expectNone(blankBusy(), 'blank busy buttons')
  )
})
