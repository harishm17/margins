/**
 * Where a product screenshot's files are, how big they are, and how wide the site draws them.
 *
 * `npm run screens` (scripts/capture-screens.ts) writes every screen at a few widths into public/screens
 * (`today-light-960.webp`, `today-light-1920.webp` ...) and lists them in screens.json. Shot serves those files as
 * they are, with no second encode, through `srcset`; the browser picks a width from the `sizes` below.
 */

/** One screen (the light and dark versions are the same size): the widths written, and the largest file's size. */
export type ScreenEntry = { widths: number[]; width: number; height: number }
export type ScreensManifest = Record<string, ScreenEntry>
export type ShotTheme = 'light' | 'dark'

/** The file of one version at one width: `today`, `dark`, 1920 give /screens/today-dark-1920.webp. */
export const screenFile = (stem: string, theme: ShotTheme, width: number) => `/screens/${stem}-${theme}-${width}.webp`

/**
 * The `src`, `srcSet` (one `w` descriptor per width) and intrinsic size of one version of a screen. `src`, for
 * anything that ignores srcset, is the second-smallest width (2x of a typical slot).
 */
export function shotSources(manifest: ScreensManifest, stem: string, theme: ShotTheme) {
  const entry = manifest[stem]
  if (!entry || entry.widths.length === 0) throw new Error(`No screenshot "${stem}" in screens.json: run npm run screens`)
  const widths = [...entry.widths].sort((a, b) => a - b)
  return {
    src: screenFile(stem, theme, widths[Math.min(1, widths.length - 1)]),
    srcSet: widths.map((width) => `${screenFile(stem, theme, width)} ${width}w`).join(', '),
    width: entry.width,
    height: entry.height,
  }
}

/**
 * The CSS width a screenshot is drawn at, as a `sizes` value. It matches the widths measured in a browser on 2026-10-28:
 * 1294 px on a 1920 px screen, 814 on 1440, 654 on 1280, 506 on 1100.
 */
export const SLOT_SIZES = {
  /** The sign-in panel from 1024px: beside the 480px form column, inside 16px and 40px (56px from 1280px) of padding. */
  auth: '(min-width: 1280px) calc(100vw - 626px), calc(100vw - 594px)',
} as const
