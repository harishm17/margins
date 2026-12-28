import { expect, test } from './helpers/page-loads'

test('a name that, read as a pattern, also matches next-card.spec.ts', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('body')).toBeVisible()
})
