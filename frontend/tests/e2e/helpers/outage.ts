import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'

/** The provider errors a test can stage: the mock and replay providers fail every model call with one (LLM_FAULT_FILE). */
export type FaultCode = 'LLM_UNAVAILABLE' | 'LLM_RATE_LIMITED' | 'LLM_CREDIT_EXHAUSTED' | 'LLM_AUTH_FAILED'

/** The file scripts/e2e-stack.sh points the AI service at ($E2E_RUN_DIR/llm-fault); a code in it is an outage, an empty file is none. */
function faultFile(): string {
  return join(process.env.E2E_RUN_DIR || join(process.cwd(), '..', '.e2e'), 'llm-fault')
}

/**
 * Every model call fails with `code` from now on, as the provider's would during an outage, until `endStagedOutage`.
 * An outage is a state, not a count of failed calls: work that makes several calls at once (exam grading) meets it on
 * each, so no call succeeds in the middle of it. Pair it with `endStagedOutage` in afterEach so no other test meets it.
 */
export function stageOutage(code: FaultCode): void {
  writeFileSync(faultFile(), code)
}

/** The provider answers again. The shared AI status may still say "unavailable": `markAiAvailable` (db.ts) clears it too. */
export function endStagedOutage(): void {
  writeFileSync(faultFile(), '')
}

/**
 * The provider runs out of credit while the page is open, and `act` sends the request that finds out: the real POST to
 * `path` must come back as the typed 503, and only then does the shared banner show. Nothing tells the page beforehand,
 * so what it shows is the failed request's doing. End the outage with `markAiAvailable` in afterEach.
 */
export async function failsInOutage(page: Page, path: RegExp, act: () => Promise<void>): Promise<void> {
  const banner = page.getByRole('status').filter({ hasText: 'AI features are paused' })
  await expect(banner).toHaveCount(0)
  stageOutage('LLM_CREDIT_EXHAUSTED')
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && path.test(new URL(response.url()).pathname))
  await act()
  const response = await answered
  expect(response.status()).toBe(503)
  expect((await response.json()).error.details.code).toBe('LLM_CREDIT_EXHAUSTED')
  await expect(banner).toBeVisible()
}
