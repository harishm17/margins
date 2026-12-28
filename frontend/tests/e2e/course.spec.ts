import { readFileSync } from 'node:fs'
import { holdJobs, waitForHeld } from '../workflows/harness/hold'
import { expect, test, type Page } from './helpers/page-loads'
import { signIn } from './helpers/auth'
import { withPrisma } from './helpers/db'
import { addFileRow, signUpAndIn } from './helpers/loop'
import { DEMO_EMAIL, FIXTURE_DOCX, FIXTURE_PDF, demoIds } from './helpers/seed-demo'

// Course setup end to end: materials, topic editor, content build, topics list, then Home and
// the Today view. One account per run so it can run again against the same database.
// Test files: tests/e2e/fixtures/algorithms.pdf and hashing.docx.
const stamp = Date.now()
const email = `course-${stamp}@example.com`
const courseName = `Course spec ${stamp}`
const PDF = FIXTURE_PDF
const DOCX = FIXTURE_DOCX

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

let courseUrl = ''

async function signUpAndCreateCourse(page: Page) {
  // The first sign-in makes the account.
  await signIn(page, email)
  await page.goto('/courses/new')
  await page.getByLabel('Course name').fill(courseName)
  await page.getByRole('button', { name: 'Create course' }).click()
  await expect(page).toHaveURL(/\/courses\/[0-9a-f-]{36}$/)
  courseUrl = page.url()
}

test('setup guide: upload materials and wait for topics', async ({ page }) => {
  await signUpAndCreateCourse(page)

  await expect(page.getByRole('heading', { level: 1, name: courseName })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Add your materials' })).toBeVisible()
  await expect(page.getByText('Drop files here or')).toBeVisible()

  // A file that is not allowed is refused in the browser, with a reason.
  await page.getByLabel('Choose files to upload').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not a study file'),
  })
  await expect(page.getByText('Use a PDF, DOCX, PPTX or DOC file.')).toBeVisible()
  await page.getByRole('button', { name: 'Dismiss notes.txt' }).click()
  await expect(page.getByText('notes.txt')).toHaveCount(0)

  // Real files go through the pipeline. The page refreshes itself, with no reload. One file at a time: topic finding
  // starts by itself when the last file is read, and two files that finish at the same moment can miss it (the guide
  // then offers a "Find topics" button), which would make what happens next depend on timing.
  await page.getByLabel('Choose files to upload').setInputFiles([PDF])
  await expect(page.getByText('algorithms.pdf')).toBeVisible()
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(1, { timeout: 60_000 })
  await page.getByLabel('Choose files to upload').setInputFiles([DOCX])
  await expect(page.getByText('hashing.docx')).toBeVisible()

  // Files read: each shows its phase while it is read. Once the topics are found step 1 folds to a line, and "Add more files"
  // opens the list again with every file in it.
  await expect(page.getByRole('link', { name: 'Check topics' })).toBeVisible({ timeout: 90_000 })
  await page.getByText('Add more files', { exact: true }).click()
  await expect(page.getByText('Every file here has been read.')).toBeVisible()
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(2)
})

test('topic editor: rename, add, reorder, merge, delete, confirm', async ({ page }) => {
  await signIn(page, email)

  await page.goto(`${courseUrl}/topics`)
  await expect(page.getByRole('heading', { level: 1, name: 'Check the topics' })).toBeVisible()
  // With units there is one list per unit ("Topics in <unit>"); the rows are every topic in all of them.
  const rows = page.getByRole('list', { name: /^Topics/ }).getByRole('listitem')
  const initial = await rows.count()
  expect(initial).toBeGreaterThanOrEqual(2)

  // Rename inline: Enter saves.
  await rows.first().getByRole('button', { name: /^Rename / }).click()
  const nameInput = page.getByLabel('Topic name').locator('visible=true')
  await nameInput.fill('Renamed first topic')
  await nameInput.press('Enter')
  await expect(rows.first().getByRole('button', { name: 'Rename Renamed first topic' })).toBeVisible()

  // Escape cancels.
  await rows.first().getByRole('button', { name: 'Rename Renamed first topic' }).click()
  await page.getByLabel('Topic name').locator('visible=true').fill('Should not stay')
  await page.getByLabel('Topic name').locator('visible=true').press('Escape')
  await expect(rows.first().getByRole('button', { name: 'Rename Renamed first topic' })).toBeVisible()

  // Add a topic.
  await page.getByLabel('Add a topic').locator('visible=true').fill('Added by hand')
  await page.getByLabel('Add a topic').locator('visible=true').press('Enter')
  await expect(rows).toHaveCount(initial + 1)
  await expect(page.getByRole('button', { name: 'Rename Added by hand' })).toBeVisible()

  // Keyboard reorder: focus the handle of the last row and press ArrowUp.
  const lastHandle = rows.last().getByRole('button', { name: /^Reorder / })
  await lastHandle.focus()
  const saved = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/api/topics/')
  )
  await lastHandle.press('ArrowUp')
  await saved
  await expect(rows.nth(initial - 1).getByRole('button', { name: 'Rename Added by hand' })).toBeVisible()
  // The order is kept on the server.
  await page.reload()
  await expect(rows.nth(initial - 1).getByRole('button', { name: 'Rename Added by hand' })).toBeVisible()

  // Merge the added topic into the first one.
  await rows.nth(initial - 1).getByRole('button', { name: 'Actions for Added by hand' }).click()
  await page.getByRole('menuitem', { name: 'Merge into...' }).click()
  await page.getByRole('menuitem', { name: 'Renamed first topic' }).click()
  await expect(page.getByRole('dialog')).toContainText('Merge Added by hand into Renamed first topic?')
  await expect(page.getByRole('dialog')).toContainText('mastery and review dates move to Renamed first topic.')
  await page.getByRole('button', { name: 'Merge topics' }).click()
  await expect(rows).toHaveCount(initial)

  // Delete asks first; cancelling keeps the topic.
  await rows.last().getByRole('button', { name: /^Actions for / }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(page.getByRole('dialog')).toContainText('Delete')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(rows).toHaveCount(initial)

  // Confirm: back to the overview, where step 3 is next: start the first topic (its notes are
  // written when it is opened, so there is no bulk "build" button).
  await page.getByRole('button', { name: 'Confirm topics' }).click()
  await expect(page).toHaveURL(courseUrl)
  await expect(page.getByRole('heading', { level: 2, name: 'Start studying' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save and start warm-up' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Build study content|Build missing content/ })).toHaveCount(0)
  await expect(page.getByText(`${initial} topics confirmed.`)).toBeVisible()
})

test('starting the first topic writes its notes, then topics list and materials', async ({ page }) => {
  await signIn(page, email)

  // Opening a topic with no notes starts them. The dev AI service may have no chunked text for
  // these files, so the job can fail with a reason and a way to try again (it is not started a
  // second time by itself). With text mapped, the notes appear.
  await page.goto(courseUrl)
  await page.getByRole('button', { name: 'Save and start warm-up' }).click()
  // A topic nobody has opened lands on the step the path names (the preparation screen, then the warm-up when it is written), not on Read.
  await expect(page).toHaveURL(/\/topics\/[0-9a-f-]{36}\?view=(warmup|read)(&entry=1)?$/)
  await expect(
    page.getByText(/couldn't be written/).or(page.getByRole('button', { name: 'Start warm-up' })).or(page.getByRole('heading', { name: 'Getting this topic ready' })).or(page.getByRole('heading', { name: 'Overview' }).first()).or(page.getByRole('button', { name: "I've read it" })).first()
  ).toBeVisible({ timeout: 60_000 })

  // The topics list: confirmed topics, and no bulk build button.
  await page.goto(`${courseUrl}/topics`)
  await expect(page.getByRole('heading', { level: 1, name: 'Topics' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Edit topics' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Build missing content/ })).toHaveCount(0)
  await page.getByRole('radio', { name: 'Needs work' }).click()
  await expect(page.getByRole('list', { name: /^Topics/ }).getByRole('listitem').first()).toBeVisible()

  // Materials: open the row menu and delete one file with a confirmation.
  await page.goto(`${courseUrl}/materials`)
  await expect(page.getByRole('heading', { level: 1, name: 'Materials' })).toBeVisible()
  await expect(page.getByText('Ready').first()).toBeVisible()
  await page.getByRole('button', { name: 'Actions for hashing.docx' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(page.getByRole('dialog')).toContainText('Delete hashing.docx?')
  await expect(page.getByRole('dialog')).toContainText('Existing topic content stays.')
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(page.getByRole('row', { name: /hashing\.docx/ })).toHaveCount(0)
  await expect(page.getByTestId('materials-notice')).toContainText('Deleted hashing.docx')
})


// Files and addresses: these own their accounts, so they do not wait on the serial setup above.
test.describe('files and addresses', () => {
  test.describe.configure({ mode: 'default' })

  async function courseWithFile(page: Page, label: string) {
    const { email } = await signUpAndIn(page, label, { own: true })
    await withPrisma((prisma) => prisma.user.update({ where: { email }, data: { seenEffortIntroAt: new Date() } }))
    const created = await page.request.post('/api/projects', { data: { name: `Materials ${Date.now()}` } })
    const id = (await created.json()).project.id as string
    await addFileRow(id, 'other.pdf')
    return id
  }
  const fileRows = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(name.replace('.', '\\.')) })

  test('a file deleted right after it was uploaded stays deleted', async ({ page }) => {
    const id = await courseWithFile(page, 'ws1-delete')
    await page.goto(`/courses/${id}/materials`)
    await page.getByLabel('Choose files to upload').setInputFiles(FIXTURE_PDF)
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(1)
    await page.getByRole('button', { name: 'Actions for algorithms.pdf' }).click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await page.getByRole('button', { name: 'Delete file' }).click()
    await expect(page.getByText('File deleted')).toBeVisible()
    // Not back as a file still being checked, now or after the page refreshes itself.
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(0)
    await page.waitForTimeout(3000)
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(0)
    await expect(page.getByText('Checking the file')).toHaveCount(0)
  })

  test('a repeated file asks first: cancel, keep both, or replace', async ({ page }) => {
    const id = await courseWithFile(page, 'ws1-duplicate')
    await page.goto(`/courses/${id}/materials`)
    const input = page.getByLabel('Choose files to upload')
    await input.setInputFiles(FIXTURE_PDF)
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(1)
    await expect(fileRows(page, 'algorithms.pdf').getByText('Ready')).toBeVisible({ timeout: 90_000 })

    // Cancel: nothing is uploaded.
    await input.setInputFiles(FIXTURE_PDF)
    const dialog = page.getByRole('dialog', { name: 'This file is already here' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await page.waitForTimeout(1000)
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(1)

    // Keep both: a second row.
    await input.setInputFiles(FIXTURE_PDF)
    await page.getByRole('dialog', { name: 'This file is already here' }).getByRole('button', { name: 'Keep both' }).click()
    // Both read, so the job held below is the replacement's and not this copy's.
    await expect(fileRows(page, 'algorithms.pdf').getByText('Ready')).toHaveCount(2, { timeout: 90_000 })

    // Replace: while the new copy waits to be read the earlier ones are there and are not called replaced.
    const release = await holdJobs('validate_material')
    try {
      await input.setInputFiles(FIXTURE_PDF)
      await page.getByRole('dialog', { name: 'This file is already here' }).getByRole('button', { name: 'Replace' }).click()
      await waitForHeld('validate_material')
      await page.reload()
      await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(3)
    } finally {
      await release()
    }
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(1, { timeout: 60_000 })
    await expect(fileRows(page, 'algorithms.pdf').getByText('Ready')).toBeVisible()
  })

  // Replace deleted the earlier copy before the new file had been read, and reported a batch by its first file (review of PR 133).
  test('replacing two files, one of them unreadable: each is reported, and the unreadable one keeps its earlier copy', async ({ page }) => {
    const id = await courseWithFile(page, 'ws1-replace')
    const good = { name: 'algorithms.pdf', mimeType: 'application/pdf', buffer: readFileSync(FIXTURE_PDF) }
    const broken = { name: 'broken.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nnot really a PDF') }
    for (const file of [good, broken]) await addFileRow(id, file.name, file.buffer.length)
    await page.goto(`/courses/${id}/materials`)
    const notice = page.getByTestId('materials-notice')
    const release = await holdJobs('validate_material')
    try {
      await page.getByLabel('Choose files to upload').setInputFiles([good, broken])
      await page.getByRole('dialog', { name: 'These files are already here' }).getByRole('button', { name: 'Replace' }).click()
      await expect(notice).toHaveText('Replacing algorithms.pdf, broken.pdf. The earlier copies go once the new ones are read.')
      await expect(page.getByRole('row').getByText('step 1 of 3')).toHaveCount(2)
      await expect(notice).not.toContainText('Replaced')
      for (const file of [good, broken]) await expect(fileRows(page, file.name)).toHaveCount(2)
    } finally {
      await release()
    }
    await expect(notice).toHaveText("Couldn't read broken.pdf, so your earlier copy is kept. Replaced the earlier copy of algorithms.pdf.", { timeout: 60_000 })
    await expect(notice).toHaveRole('alert')
    await expect(fileRows(page, 'algorithms.pdf')).toHaveCount(1)
    await expect(fileRows(page, 'broken.pdf')).toHaveCount(2)
    await expect(fileRows(page, 'broken.pdf').filter({ hasText: 'Your earlier copy is kept.' })).toHaveCount(1)
  })

  // A NUL byte is not valid database input: it must be "not found", not a server error.
  // A file read by an instance from before Replace is ready next to its earlier copy, until the AI service's next round.
  test('a replaced file that is read before its earlier copy goes says so, and looks again by itself', async ({ page }) => {
    const id = await courseWithFile(page, 'ws1-read')
    const file = { name: 'algorithms.pdf', mimeType: 'application/pdf', buffer: readFileSync(FIXTURE_PDF) }
    await addFileRow(id, file.name, file.buffer.length)
    const old = await withPrisma((prisma) => prisma.material.findFirstOrThrow({ where: { projectId: id, filename: file.name }, select: { id: true } }))
    await page.clock.install()
    await page.goto(`/courses/${id}/materials`)
    await page.clock.resume()
    const notice = page.getByTestId('materials-notice')
    const release = await holdJobs('validate_material')
    try {
      await page.getByLabel('Choose files to upload').setInputFiles(file)
      await page.getByRole('dialog', { name: 'This file is already here' }).getByRole('button', { name: 'Replace' }).click()
      const held = await waitForHeld('validate_material')
      await withPrisma(async (prisma) => {
        await prisma.material.updateMany({ where: { projectId: id, id: { not: old.id }, filename: file.name }, data: { validationStatus: 'valid' } })
        await prisma.processingJob.updateMany({ where: { id: { in: held }, projectId: id }, data: { status: 'completed', completedAt: new Date() } })
      })
      const read = 'algorithms.pdf has been read. The earlier copy will be removed in a few minutes.'
      await expect(notice).toHaveText(read, { timeout: 30_000 })

      // The refreshes that follow a finished file (after 3 and 8 seconds) are over; from here on only the notice's own look is left.
      const refreshed = page.waitForResponse((response) => response.url().includes('_rsc='))
      await page.clock.fastForward(9_000)
      await (await refreshed).finished()
      await page.waitForTimeout(1000)
      await withPrisma((prisma) => prisma.material.delete({ where: { id: old.id } }))
      await expect(notice).toHaveText(read)
      await page.clock.fastForward(15_000)
      await expect(notice).toHaveText('Replaced the earlier copy of algorithms.pdf.')
      await expect(fileRows(page, file.name)).toHaveCount(1)
    } finally {
      await release()
    }
  })

  test('an address that names nothing answers 404, in the app and in the exam shell', async ({ page }) => {
    const { course } = demoIds()
    await signIn(page, DEMO_EMAIL)
    for (const path of [
      '/courses/not-a-uuid',
      `/courses/${course}/exams/not-a-uuid`,
      `/courses/${course}/exams/not-a-uuid/take`,
      `/courses/${course}/topics/not-a-uuid`,
      '/courses/%00',
      `/courses/${course}/exams/%00`,
    ]) {
      const response = await page.goto(path)
      expect(response?.status(), path).toBe(404)
      await expect(page.getByRole('heading', { level: 1, name: "We couldn't find that page" }), path).toBeVisible()
    }
    // In a query it is dropped, and the page opens.
    for (const path of [`/courses/${course}/ask?concept=%00`, `/courses/${course}/map?concept=a%00b`]) {
      expect((await page.goto(path))?.status(), path).toBe(200)
    }
  })
})
