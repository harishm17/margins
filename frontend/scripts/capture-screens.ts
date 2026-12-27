/**
 * Refreshes the product screenshots on the sign-in page, in the README and on the social card
 * from the real app: it seeds a showcase course (scripts/screens/seed-showcase.ts, written by hand, no model
 * output), signs in as that student, and captures each screen in light and dark as WebP.
 *
 *   cd frontend
 *   DATABASE_URL=postgresql://... PLAYWRIGHT_BASE_URL=http://localhost:3000 npm run screens
 *
 * The stack is the one the e2e specs use (scripts/e2e-stack.sh start, on a migrated database); the AI service
 * can run on the mock LLM because nothing is generated. It signs in with the local-only test sign-in
 * (ENABLE_TEST_LOGIN=true, which scripts/e2e-stack.sh sets), so only local stacks are accepted.
 *
 *   npm run screens -- --only today,ask     capture some screens (names below)
 *   npm run screens -- --no-seed            reuse the showcase account already in the database
 *   npm run screens -- --out /tmp/screens   write somewhere else (default: public/screens)
 *   npm run screens -- --raw /tmp/raw       also keep each capture as PNG (the reference the WebP files are
 *                                           measured against)
 *
 * Image quality. Every screen is written at the widths its slots need (see WIDTHS). The browser draws the page at each width's own density (1920px of a
 * 928px crop is 2.07 device pixels per CSS pixel), so nothing is resampled, and each file is lossless WebP: text
 * and 1px coloured lines come out exactly as the browser drew them. A resampled screenshot has many more distinct
 * pixel values and comes out three to eight times larger as lossless WebP. The site serves these files as they
 * are (Shot in src/features/marketing/shot.tsx, no image optimizer), so nothing encodes them a second time.
 *
 * Output: public/screens/<name>-<light|dark>-<width>.webp, src/features/marketing/screens.json (the widths and
 * sizes Shot reads) and public/screens/today-og.png for the social card. Pages are read in the UTC time zone so
 * "today" on the page matches the seed.
 */
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Browser, type Page } from '@playwright/test'
import { PrismaClient } from '@prisma/client'
import sharp from 'sharp'
import { seedShowcase, type ShowcaseIds } from './screens/seed-showcase'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const option = (name: string) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

const BASE = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const DEFAULT_OUT = path.join(__dirname, '..', 'public', 'screens')
const OUT = path.resolve(option('out') ?? DEFAULT_OUT)
/** The list Shot reads. A run with --out elsewhere writes its own list there and leaves the site's alone. */
const MANIFEST =
  OUT === path.resolve(DEFAULT_OUT) ? path.join(__dirname, '..', 'src', 'features', 'marketing', 'screens.json') : path.join(OUT, 'screens.json')
const RAW = option('raw') ? path.resolve(option('raw') as string) : null
const ONLY = option('only')?.split(',')

const LOCAL = new Set(['localhost', '127.0.0.1', '::1'])
function assertLocal() {
  const baseHost = new URL(BASE).hostname.replace(/^\[|\]$/g, '')
  let dbHost = ''
  try {
    dbHost = new URL(process.env.DATABASE_URL ?? '').hostname
  } catch {}
  if (!LOCAL.has(baseHost) || !LOCAL.has(dbHost)) {
    console.error(
      `Refusing to run: the web app (${baseHost || 'unset'}) and the database (${dbHost || 'unset'}) must both be local. ` +
        'It signs in with the local-only test sign-in.'
    )
    process.exit(1)
  }
}

type Theme = 'light' | 'dark'
type Crop = [x: number, y: number, width: number, height: number]

type Shot = {
  name: string
  /** CSS pixels. */
  viewport: { width: number; height: number }
  /** Where to go, from the ids. */
  url: (ids: ShowcaseIds) => string
  /** Anything to do once the page has loaded: open a card, scroll, click. */
  prepare?: (page: Page, ids: ShowcaseIds) => Promise<void>
  /** The part of the viewport to keep, in CSS pixels, or worked out from the page. Default: all of it. */
  crop?: Crop | ((page: Page) => Promise<Crop>)
  /**
   * Make the crop this ratio (width / height) by adding the page's background under it, when the page ends
   * before the frame does.
   */
  padTo?: number
  /** The widths to write, in pixels. Default: WIDTHS. */
  widths?: number[]
  /** Default: both. A screen only the README shows needs only the light version. */
  themes?: Theme[]
  /** Also write the light version as a PNG of this size for the social card (next/og cannot read WebP). */
  og?: { file: string; /** Write only the PNG, no WebP files and no manifest entry. */ only?: boolean }
}

/** The widths written for a README picture, in pixels: GitHub draws it at most 860px wide. Other slots list their own. */
const WIDTHS = [960, 1920]
/**
 * The largest a lossless file may be, in bits per pixel, before it is written near-lossless instead. Drawn at
 * their own density these screenshots come out at 0.1-0.8 bits per pixel; 1.5 is about twice
 * that, so only a screen that is mostly photo or noise goes over, where near-lossless (lossless coding of a lightly quantised image, still no chroma subsampling) costs nothing visible. Lossy WebP,
 * which halves the colour resolution, is never used.
 */
const BITS_PER_PIXEL_BUDGET = 1.5

const SIDEBAR = 248
/**
 * The main column of a 1180px page, for crops: from 2px right of the sidebar (whose border is its last pixel, and
 * would show as a sliver at some densities) to 2px from the right edge. 928 is a multiple of 4, so 4:3 is exact.
 */
const MAIN = { left: SIDEBAR + 2, width: 928 }
/**
 * The top bar turns translucent once the page scrolls (bg-canvas/80 with a blur). In a still picture what shows
 * through it reads as a smudge, so the captures draw it opaque, as it looks before the page scrolls.
 */
const STILL_CSS = 'header[data-scrolled] { background-color: var(--canvas) !important; backdrop-filter: none !important; }'
/** The README's pictures are 4:3. */
const FRAME = 4 / 3
const course = (ids: ShowcaseIds) => `/courses/${ids.courseId}`
const topic = (ids: ShowcaseIds) => `${course(ids)}/topics/${ids.graphTopicId}`

/** Scrolls the page's main scroller so that `locator` sits `top` CSS pixels from the top of the viewport. */
async function scrollTo(locator: import('@playwright/test').Locator, top: number) {
  await locator.evaluate((element, target) => {
    const scrollers = Array.from(document.querySelectorAll<HTMLElement>('*')).filter(
      (node) => node.scrollHeight > node.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(node).overflowY)
    )
    const main = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
    const delta = element.getBoundingClientRect().top - target
    if (main) main.scrollTop += delta
    else window.scrollBy(0, delta)
  }, top)
  await locator.page().waitForTimeout(400)
}

/** Opens the chat thread "BFS or DFS" (its link is in the DOM on a phone too, inside the thread picker). */
async function openThread(page: Page) {
  const href = await page.locator('a[href*="thread="]', { hasText: 'BFS or DFS' }).first().getAttribute('href')
  if (!href) throw new Error('the showcase chat thread is missing')
  await page.goto(`${BASE}${href}`)
  await settle(page)
}

async function box(page: Page, locator: import('@playwright/test').Locator, what: string) {
  const found = await locator.boundingBox()
  if (!found) throw new Error(`${what} is not on the page`)
  return found
}

type Bounds = { top: number; bottom: number; left: number; right: number }

/**
 * The smallest crop of `ratio` (width / height) that holds `content`. It grows evenly on both sides of the
 * short dimension, shifted to stay inside `bounds` (the viewport by default; pass the space between the
 * neighbouring elements so no heading or row is cut in half), or the run fails. Widths are a multiple of 4, so
 * 4:3 comes out exact.
 */
function fitRatio(page: Page, content: Crop, ratio: number, limits: Partial<Bounds> = {}): Crop {
  const viewport = page.viewportSize()!
  const bounds: Bounds = { top: 0, left: 0, bottom: viewport.height, right: viewport.width, ...limits }
  let [x, y, width, height] = content.map(Math.round) as Crop
  width = Math.ceil(width / 4) * 4
  const place = (start: number, size: number, extra: number, low: number, high: number) =>
    Math.max(low, Math.min(Math.round(start - extra / 2), high - size - extra))
  if (width / height > ratio) {
    const taller = Math.round(width / ratio)
    y = place(y, height, taller - height, bounds.top, bounds.bottom)
    height = taller
  } else {
    const wider = Math.ceil((height * ratio) / 4) * 4
    x = place(x, width, wider - width, bounds.left, bounds.right)
    width = wider
    height = Math.round(width / ratio)
  }
  if (x < bounds.left || y < bounds.top || x + width > bounds.right || y + height > bounds.bottom) {
    throw new Error(`a ${ratio.toFixed(3)} crop around [${content.map(Math.round).join(', ')}] does not fit in ${JSON.stringify(bounds)}`)
  }
  return [x, y, width, height]
}

/**
 * The bottom (CSS px) of the last whole list row that ends within `limit`, for a crop that stops on a row
 * boundary instead of cutting a row. Only top-level list items count (not the chips inside a row).
 */
async function lastWholeRow(page: Page, limit: number, what: string, rows: string) {
  const bottoms = await page
    .locator(rows)
    .evaluateAll((items) => items.filter((item) => item.getBoundingClientRect().height > 40).map((item) => item.getBoundingClientRect().bottom))
  const fits = bottoms.filter((value) => value <= limit)
  if (!fits.length) throw new Error(`${what}: no whole row ends above ${limit}px`)
  return Math.round(Math.max(...fits))
}

/** The crop of the main column from the top of the page to the last whole row, padded to 4:3 (`padTo`). */
async function rowsCrop(page: Page, what: string, rows: string): Promise<Crop> {
  const limit = Math.round(MAIN.width / FRAME)
  const bottom = await lastWholeRow(page, limit - 12, what, rows)
  return [MAIN.left, 0, MAIN.width, bottom + 12]
}

const SHOTS: Shot[] = [
  // The sign-in page's panel, and the first picture of the README: the whole window.
  // The panel is drawn at 100vw - 626px above 1280px: 1294px on a 1920px screen, so 2592 is 2x of it there.
  {
    name: 'today',
    viewport: { width: 1180, height: 800 },
    url: course,
    // The window is made as tall as the page's last day needs, so the list up to the exam is whole.
    prepare: async (page) => {
      const last = await box(page, page.locator('section[aria-labelledby="upcoming-heading"]'), 'the days up to the exam')
      await page.setViewportSize({ width: 1180, height: Math.round(last.y + last.height + 24) })
      await page.waitForTimeout(300)
    },
    crop: async (page) => [0, 0, 1180, page.viewportSize()!.height],
    widths: [960, 1500, 1920, 2592],
  },
  {
    // The social card (app/opengraph-image.tsx) draws this picture whole, 592px wide, beside the headline: today's
    // tasks from the top bar down to the last of them. No sidebar: the card has the brand. 1184px is 2x of the card's.
    name: 'today-og',
    viewport: { width: 1024, height: 900 },
    url: course,
    crop: async (page) => {
      const tasks = await box(page, page.locator('section[aria-labelledby="today-heading"]'), "today's tasks")
      return [SIDEBAR + 2, 0, 774, Math.round(tasks.y + tasks.height + 12)]
    },
    widths: [1184],
    themes: ['light'],
    og: { file: 'today-og.png', only: true },
  },
  {
    name: 'topics-edit',
    viewport: { width: 1180, height: 760 },
    url: (ids) => `${course(ids)}/topics?edit=1`,
    // From the top of the page to the last whole topic row, on the page's background down to 4:3.
    crop: (page) => rowsCrop(page, 'the topic list', 'main li:not(li li)'),
    padTo: FRAME,
    themes: ['light'],
  },
  // The Read step of a topic: the student's own pages with their links to the original.
  {
    name: 'notes-detail',
    viewport: { width: 1180, height: 790 },
    url: (ids) => `${topic(ids)}?view=read`,
    themes: ['light'],
  },
  {
    name: 'practice',
    viewport: { width: 1180, height: 960 },
    url: (ids) => `${topic(ids)}?view=practice`,
    prepare: async (page) => {
      await page.getByRole('radio', { name: /Breadth-first search/ }).click()
      await page.getByRole('button', { name: 'Check' }).click()
      await page.getByRole('button', { name: 'Next step' }).click()
      await page.getByLabel('Your answer').fill('a queue')
      await page.getByRole('button', { name: 'Check' }).click()
      await page.getByRole('button', { name: 'Next step' }).click()
      // The hint stays locked until the step has a first try (attempt first), which is what the shot shows.
      await page.getByLabel('Your answer').fill('2')
    },
    themes: ['light'],
  },
  {
    name: 'ask',
    // A little wider than the other pages: at 1180px the answer and its sources are taller than 4:3 of the
    // conversation column.
    viewport: { width: 1240, height: 820 },
    url: (ids) => `${course(ids)}/ask`,
    prepare: async (page) => {
      await openThread(page)
      await page.getByText('Both take').waitFor()
      // The source list is folded under "N sources"; the frame shows it open.
      await page.locator('main').getByRole('button', { name: /^\d+ sources?$/ }).last().click()
      await page.getByRole('button', { name: /Source 1/ }).first().hover()
      await page.getByText('Open page').first().waitFor()
      await page.waitForTimeout(400)
    },
    // The answer with its citation card open, down to the last source row, at 4:3, inside the conversation column (right of the thread list). The question above the answer
    // does not fit in 4:3 with the sources, so it is left out.
    crop: async (page) => {
      const label = await box(page, page.locator('main').getByText('Margins', { exact: true }).last(), 'the answer')
      const sources = page.locator('main').getByText(/^(week4-graph-traversal|clrs-ch22-graph-algorithms)\.pdf, pp?\. /)
      const last = await box(page, sources.last(), 'the last source row')
      const threads = await box(page, page.locator('main aside').first(), 'the thread list')
      const left = Math.ceil(threads.x + threads.width) + 2
      const right = page.viewportSize()!.width - 2
      const top = Math.round(label.y - 16)
      return fitRatio(page, [left, top, right - left, last.y + last.height + 16 - top], FRAME, { left, right, top: top - 24 })
    },
    themes: ['light'],
  },
]

async function signIn(browser: Browser, ids: ShowcaseIds) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await page.goto(`${BASE}/login`)
  const form = page.getByRole('form', { name: 'Test sign-in' })
  if (!(await form.count())) throw new Error('No test sign-in on /login: start the web app with ENABLE_TEST_LOGIN=true.')
  await form.getByLabel('Email').fill(ids.email)
  await form.getByRole('button', { name: 'Test sign-in' }).click()
  await page.waitForURL('**/home', { timeout: 90_000 })
  const state = await context.storageState()
  await context.close()
  return state
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle').catch(() => {})
  await page.evaluate(() => document.fonts?.ready).catch(() => {})
  await page.waitForTimeout(600)
}

type Written = { widths: number[]; width: number; height: number }

/**
 * One file as lossless WebP. Over BITS_PER_PIXEL_BUDGET, near-lossless at decreasing levels until it fits; the
 * smallest is kept and reported if none does. Returns the bytes and how they were encoded.
 */
async function encode(pixels: Buffer, width: number, height: number) {
  const budget = Math.round((width * height * BITS_PER_PIXEL_BUDGET) / 8)
  let best: { data: Buffer; mode: string } | null = null
  for (const [mode, nearLossless] of [
    ['lossless', 100],
    ['near-lossless 80', 80],
    ['near-lossless 60', 60],
  ] as [string, number][]) {
    // For lossless WebP, `quality` is how hard the encoder works (100: smallest file), not a loss of detail.
    const options = nearLossless === 100 ? { lossless: true, quality: 100, effort: 6 } : { nearLossless: true, quality: nearLossless, effort: 6 }
    const data = await sharp(pixels).webp(options).toBuffer()
    if (!best || data.length < best.data.length) best = { data, mode }
    if (data.length <= budget) return { ...best, budget, over: false }
  }
  return { ...(best as { data: Buffer; mode: string }), budget, over: true }
}

/** Deletes files of this screen that the run no longer writes: other widths, the old unsized names, a dropped theme. */
function removeStale(name: string, themes: Theme[], widths: number[]) {
  if (!fs.existsSync(OUT)) return
  for (const file of fs.readdirSync(OUT)) {
    const match = new RegExp(`^${name}-(light|dark)(?:-(\\d+))?\\.(webp|png)$`).exec(file)
    if (!match) continue
    const [, theme, width] = match
    const keep = themes.includes(theme as Theme) && width !== undefined && widths.includes(Number(width))
    if (!keep) fs.rmSync(path.join(OUT, file))
  }
}

type Session = { browser: Browser; state: Awaited<ReturnType<typeof signIn>>; prisma: PrismaClient; ids: ShowcaseIds }

/** Puts the database back the way a capture of `shot` expects it, before every page load. */
async function resetFor(shot: Shot, { prisma, ids }: Session) {
  // Practice answers, and what is being typed, are saved as the student goes, so each load starts from a clean slate.
  if (shot.name === 'practice') {
    await prisma.practiceProgress.deleteMany({ where: { userId: ids.userId } })
    await prisma.studyDraft.deleteMany({ where: { userId: ids.userId } })
  }
}

/** Loads `shot` in `theme` at `scale` device pixels per CSS pixel, ready to capture, and works out its crop. */
async function load(session: Session, shot: Shot, theme: Theme, scale: number) {
  await resetFor(shot, session)
  const context = await session.browser.newContext({
    viewport: shot.viewport,
    deviceScaleFactor: scale,
    colorScheme: theme,
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    storageState: session.state,
  })
  await context.addInitScript((value) => {
    try {
      localStorage.setItem('theme', value)
    } catch {}
  }, theme)
  const page = await context.newPage()
  await page.goto(`${BASE}${shot.url(session.ids)}`)
  await settle(page)
  await page.addStyleTag({ content: STILL_CSS })
  if (shot.prepare) await shot.prepare(page, session.ids)
  await page.waitForTimeout(300)
  const crop: Crop | undefined = typeof shot.crop === 'function' ? await shot.crop(page) : shot.crop
  return { context, page, crop: (crop ?? [0, 0, shot.viewport.width, shot.viewport.height]).map(Math.round) as Crop }
}

/**
 * Captures one screen in one theme at each of its widths. The page is drawn by the browser at each width's own
 * density (1920px of a 932px crop is 2.06 device pixels per CSS pixel), so no file is resampled: text and 1px
 * lines are as sharp as the browser makes them, and the lossless files stay small. Only the social card, smaller
 * than 1x, is scaled down (Lanczos) from the largest capture.
 */
async function capture(session: Session, shot: Shot, theme: Theme): Promise<Written> {
  const widths = [...(shot.widths ?? WIDTHS)].sort((a, b) => a - b)
  // The crop is worked out from the layout, which is the same at every density; a first load at 1x finds it.
  const probe = await load(session, shot, theme, 1)
  const crop = probe.crop
  await probe.context.close()
  const [x, y, width, height] = crop

  fs.mkdirSync(OUT, { recursive: true })
  let size = { width: 0, height: 0 }
  let largest: Buffer | null = null
  for (const target of widths) {
    const scale = target / width
    const { context, page, crop: again } = await load(session, shot, theme, scale)
    if (again.join() !== crop.join()) throw new Error(`${shot.name}: the crop moved from [${crop.join(', ')}] to [${again.join(', ')}] at ${scale.toFixed(3)}x`)
    let png = await sharp(await page.screenshot({ clip: { x, y, width, height } }))
      .removeAlpha()
      .png()
      .toBuffer()
    await context.close()
    if (shot.padTo) {
      // The page ends inside the frame: add more of its background, the colour of the crop's bottom-left corner.
      const meta = await sharp(png).metadata()
      const missing = Math.round(target / shot.padTo) - (meta.height as number)
      if (missing < 0) throw new Error(`${shot.name}: the crop is already taller than ${shot.padTo.toFixed(3)}`)
      const corner = await sharp(png)
        .extract({ left: 2, top: (meta.height as number) - 2, width: 1, height: 1 })
        .raw()
        .toBuffer()
      png = await sharp(png)
        .extend({ bottom: missing, background: { r: corner[0], g: corner[1], b: corner[2] } })
        .png()
        .toBuffer()
    }
    const meta = await sharp(png).metadata()
    if (meta.width !== target) throw new Error(`${shot.name}: asked for ${target}px, the browser drew ${meta.width}px`)
    if (RAW) {
      fs.mkdirSync(RAW, { recursive: true })
      fs.writeFileSync(path.join(RAW, `${shot.name}-${theme}-${target}.png`), png)
    }
    largest = png
    size = { width: target, height: meta.height as number }
    if (shot.og?.only) continue
    const result = await encode(png, target, meta.height as number)
    fs.writeFileSync(path.join(OUT, `${shot.name}-${theme}-${target}.webp`), result.data)
    const bpp = ((result.data.length * 8) / (target * (meta.height as number))).toFixed(2)
    const over = result.over ? `  OVER BUDGET (${Math.round(result.budget / 1024)} KB)` : ''
    console.log(`${shot.name}-${theme}-${target}.webp  ${target}x${meta.height}  ${Math.round(result.data.length / 1024)} KB  ${bpp} bpp  ${result.mode}${over}`)
  }
  if (theme === 'light' && shot.og && largest) {
    await sharp(largest).png({ compressionLevel: 9 }).toFile(path.join(OUT, shot.og.file))
    console.log(`${shot.og.file}  ${size.width}x${size.height}`)
  }
  return { widths, ...size }
}

/** Adds what this run wrote to the list Shot reads (a run with --only keeps the other screens). */
function writeManifest(written: Record<string, Written>) {
  const current = fs.existsSync(MANIFEST) ? (JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as Record<string, Written>) : {}
  const next = { ...current, ...written }
  const sorted = Object.fromEntries(
    Object.keys(next)
      .sort()
      .map((key) => [key, next[key]])
  )
  fs.writeFileSync(MANIFEST, `${JSON.stringify(sorted, null, 2)}\n`)
  console.log(`Wrote ${path.relative(process.cwd(), MANIFEST)}`)
}

async function main() {
  assertLocal()
  const prisma = new PrismaClient()
  const browser = await chromium.launch()
  try {
    let ids: ShowcaseIds
    if (flag('no-seed')) {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'showcase@example.com' } })
      const found = await prisma.project.findFirstOrThrow({
        where: { userId: user.id, name: 'CS 161 Algorithms' },
        include: { topics: { orderBy: { orderIndex: 'asc' } }, sampleExams: true },
      })
      ids = {
        email: user.email,
        userId: user.id,
        courseId: found.id,
        topicIds: found.topics.map((item) => item.id),
        graphTopicId: found.topics.find((item) => item.name === 'Graph traversal')?.id as string,
        materialIds: {},
        examId: found.sampleExams[0].id,
        threadId: '',
      }
    } else {
      ids = await seedShowcase(prisma)
      console.log('Seeded the showcase course.')
    }
    const session: Session = { browser, prisma, ids, state: await signIn(browser, ids) }
    const shots = SHOTS.filter((shot) => !ONLY || ONLY.includes(shot.name))
    const written: Record<string, Written> = {}
    for (const shot of shots) {
      const themes = shot.themes ?? ['light', 'dark']
      removeStale(shot.name, themes, shot.widths ?? WIDTHS)
      for (const theme of themes) {
        const result = await capture(session, shot, theme)
        const other = written[shot.name]
        // Shot draws both themes in one box, so they must be the same size (a crop worked out from the page can differ).
        if (other && (other.width !== result.width || other.height !== result.height)) {
          throw new Error(`${shot.name}: light is ${other.width}x${other.height} but ${theme} is ${result.width}x${result.height}`)
        }
        if (!shot.og?.only) written[shot.name] = result
      }
      if (shot.name === 'practice') await prisma.practiceProgress.deleteMany({ where: { userId: ids.userId } })
    }
    writeManifest(written)
  } finally {
    await browser.close()
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
