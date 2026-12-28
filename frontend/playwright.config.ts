import { defineConfig, devices } from '@playwright/test'

// Runs against a live stack (the web app, the AI service with LLM_PROVIDER=mock, and the database
// in DATABASE_URL). global-setup.ts seeds the demo course the specs share. Set PLAYWRIGHT_BASE_URL
// to the app's address.
const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000'

export default defineConfig({
  // The e2e specs only: the workflow tests in tests/workflows are node:test files, which run as soon as they are loaded.
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  timeout: 60_000,
  // The whole run, the demo seed included. CI's step has 30 minutes: Playwright stops before that by itself, and still
  // writes its reports.
  globalTimeout: process.env.CI ? 25 * 60_000 : 0,
  fullyParallel: false,
  workers: 1,
  // A test.only left in a spec would leave the other tests out without a word.
  forbidOnly: !!process.env.CI,
  // A flaky test does not stop a deploy. It is not hidden either: CI's e2e-verified job lists every test that needed a retry.
  retries: process.env.CI ? 2 : 0,
  // The list gives every spec's time in CI's log, so a slow one is seen. The e2e-verified job reads the JSON.
  reporter: process.env.CI
    ? [['list'], ['github'], ['html', { open: 'never' }], ...(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ? [['json'] as const] : [])]
    : 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
