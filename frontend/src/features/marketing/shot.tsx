/* eslint-disable @next/next/no-img-element -- the screenshots are written at the widths they need (npm run screens) and served as they are, without the image optimizer's second, lossy encode */
import { cn } from '@/lib/utils'
import SCREENS from './screens.json'
import { shotSources, type ScreensManifest, type ShotTheme } from './shot-sources'

type ShotProps = {
  /** File stem in public/screens: `today` serves today-light-<width>.webp and today-dark-<width>.webp. */
  name: string
  alt: string
  /** The width it is drawn at (SLOT_SIZES). */
  sizes: string
  className?: string
}

const THEMES: ShotTheme[] = ['light', 'dark']

/**
 * A product screenshot in the light or dark version, switched with the theme class on <html>. Only the visible
 * theme's image is fetched.
 */
export function Shot({ name, alt, sizes, className }: ShotProps) {
  return (
    <>
      {THEMES.map((theme) => {
        const { src, srcSet, width, height } = shotSources(SCREENS as ScreensManifest, name, theme)
        // React sets attributes in order: `loading` first and `src` last, as next/image does, or Safari and Firefox
        // fetch `src` before they know the image is lazy and before `srcSet` and `sizes` are set
        // (facebook/react#25883).
        return (
          <img
            key={theme}
            alt={alt}
            loading="lazy"
            decoding="async"
            srcSet={srcSet}
            sizes={sizes}
            width={width}
            height={height}
            className={cn(theme === 'light' ? 'dark:hidden' : 'hidden dark:block', className)}
            src={src}
          />
        )
      })}
    </>
  )
}
