import { test as base, type BrowserContext, type Page } from '@playwright/test'
import { controlsAreLive, streamedPartsArrived } from './settle'

// Every e2e spec and workflow takes `test` from here (the lint config enforces it), so every page load waits the same way.
export * from '@playwright/test'

/**
 * A page load streams the page's slower parts. React sends each one hidden at the end of the document
 * (`<div hidden id="S:0">`) and then moves it into place, and the move can come after the load event. Until then a
 * locator finds that part twice: a strict-mode violation, or a count twice what it should be. So every full load a
 * test waits for (goto, reload, back, forward, waitForURL) also waits until the streamed parts are in place. A
 * client-side navigation (a Link, router.push) sends no hidden copies, so it needs no wait. The same loads wait until the
 * page's controls work (`controlsAreLive`).
 */
const LOADS = ['goto', 'reload', 'goBack', 'goForward', 'waitForURL'] as const
const settled = new WeakSet<Page>()

type Load = (...args: unknown[]) => Promise<unknown>

function waitsForStreamedParts(page: Page) {
  if (settled.has(page)) return
  settled.add(page)
  const methods = page as unknown as Record<(typeof LOADS)[number], Load>
  for (const name of LOADS) {
    const load = methods[name].bind(page)
    methods[name] = async (...args) => {
      const result = await load(...args)
      // `waitUntil: 'commit'` asks to return before the document has arrived; that caller waits for what it needs.
      const options = args.find((arg): arg is { waitUntil?: string } => typeof arg === 'object' && arg !== null && 'waitUntil' in arg)
      if (options?.waitUntil !== 'commit') {
        await streamedPartsArrived(page)
        await controlsAreLive(page)
      }
      return result
    }
  }
}

function pagesWaitForStreamedParts(context: BrowserContext) {
  context.on('page', waitsForStreamedParts)
  context.pages().forEach(waitsForStreamedParts)
}

export const test = base.extend({
  // Playwright makes the test's own context through browser.newContext, as a spec does for a second device or user.
  browser: [
    async ({ browser }, provide) => {
      const newContext = browser.newContext.bind(browser)
      browser.newContext = async (...args) => {
        const context = await newContext(...args)
        pagesWaitForStreamedParts(context)
        return context
      }
      await provide(browser)
    },
    { scope: 'worker' },
  ],
})
