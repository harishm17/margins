import test from 'node:test'
import assert from 'node:assert/strict'
import SCREENS from './screens.json'
import { SLOT_SIZES, shotSources, type ScreensManifest } from './shot-sources'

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

/**
 * What a browser makes of a `sizes` value at a viewport width: the first entry whose media query matches, as CSS
 * px. Handles what SLOT_SIZES uses: `(min-width: Npx)` and lengths in px, vw and calc() with + - * /.
 */
function slotWidth(sizes: string, viewport: number): number {
  const entries = sizes.split(/,(?![^(]*\))/).map((entry) => entry.trim())
  for (const entry of entries) {
    const media = /^\(min-width:\s*(\d+)px\)\s+(.+)$/.exec(entry)
    if (media && viewport < Number(media[1])) continue
    return evaluate(media ? media[2] : entry, viewport)
  }
  throw new Error(`no entry of "${sizes}" matches ${viewport}px`)
}

function evaluate(length: string, viewport: number): number {
  const tokens = length.replace(/^calc/, '').match(/\d+(?:\.\d+)?(?:px|vw)?|[-+*/()]/g) ?? []
  let index = 0
  const value = (token: string) => (token.endsWith('vw') ? (parseFloat(token) * viewport) / 100 : parseFloat(token))
  const factor = (): number => {
    const token = tokens[index++]
    if (token === '(') {
      const inner = sum()
      index++ // ')'
      return inner
    }
    return value(token)
  }
  const product = (): number => {
    let result = factor()
    while (tokens[index] === '*' || tokens[index] === '/') result = tokens[index++] === '*' ? result * factor() : result / factor()
    return result
  }
  const sum = (): number => {
    let result = product()
    while (tokens[index] === '+' || tokens[index] === '-') result = tokens[index++] === '+' ? result + product() : result - product()
    return result
  }
  return sum()
}

/**
 * The image box widths (CSS px) measured with a real browser on the sign-in page
 * (getBoundingClientRect of each <img>, 2026-10-28). Each slot's `sizes` must match them to the pixel.
 */
const MEASURED: [slot: keyof typeof SLOT_SIZES, viewport: number, width: number][] = [
  ['auth', 1920, 1294],
  ['auth', 1440, 814],
  ['auth', 1280, 654],
  ['auth', 1100, 506],
]

/** The candidate a browser takes from a srcset: the smallest at least as dense as the screen, else the largest. */
function pick(widths: number[], slot: number, dpr: number) {
  const sorted = [...widths].sort((a, b) => a - b)
  return sorted.find((width) => width / slot >= dpr) ?? sorted[sorted.length - 1]
}

/** The screens the sign-in panel is drawn on: viewport width, device pixel ratio. */
const DESKTOP_SCREENS: [number, number][] = [
  [1100, 1],
  [1100, 2],
  [1280, 2],
  [1440, 1],
  [1440, 2],
  [1920, 1],
  [1920, 2],
]

test('the sign-in screenshot is served at least as dense as the screen, up to 1920px wide', () => {
  const entry = (SCREENS as ScreensManifest).today
  assert.ok(entry, 'today is missing from screens.json')
  for (const [viewport, dpr] of DESKTOP_SCREENS) {
    const width = slotWidth(SLOT_SIZES.auth, viewport)
    const chosen = pick(entry.widths, width, dpr)
    assert.ok(chosen / width >= dpr, `auth at ${viewport}px x${dpr}: needs ${Math.ceil(width * dpr)}px, largest is ${chosen}px`)
  }
})
