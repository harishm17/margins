import test from 'node:test'
import assert from 'node:assert/strict'
import SCREENS from './screens.json'
import { shotSources, type ScreensManifest } from './shot-sources'

const manifest: ScreensManifest = {
  plan: { widths: [2592, 960, 1920], width: 2592, height: 1772 },
  single: { widths: [800], width: 800, height: 600 },
}

test('shotSources lists every width, smallest first, with w descriptors', () => {
  const sources = shotSources(manifest, 'plan', 'light')
  assert.equal(sources.srcSet, '/screens/plan-light-960.webp 960w, /screens/plan-light-1920.webp 1920w, /screens/plan-light-2592.webp 2592w')
  assert.equal(sources.src, '/screens/plan-light-1920.webp')
  assert.deepEqual([sources.width, sources.height], [2592, 1772])
})

test('shotSources fails loudly for a screen that was never captured', () => {
  assert.throws(() => shotSources(manifest, 'missing', 'light'), /npm run screens/)
})

test('the sign-in screenshot is sharp on a 1920px screen at 2x', () => {
  // Drawn 1294px wide there (measured in a browser 2026-10-28; SLOT_SIZES.auth gives 1920 - 626).
  assert.ok(Math.max(...(SCREENS as ScreensManifest).today.widths) >= 2 * 1294)
})
