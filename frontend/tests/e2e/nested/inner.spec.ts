import { expect, test } from '../helpers/page-loads'

test('a spec in a folder, passing only on its first retry', async ({ page }) => {
  await page.goto('/')
  expect(test.info().retry, 'fails on purpose the first time').toBeGreaterThan(0)
})
