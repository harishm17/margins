/**
 * How long a file usually takes to be read, from the jobs that already finished. Nothing here is
 * made up: the figure is fitted to real durations, it is offered only when there are enough of
 * them to mean something, and it is worded as "usually", not as a promise. The pipeline reports
 * only phase changes (checked, read, indexed), never a percentage, so there is no percentage here.
 */

const MIN_SAMPLES = 5

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Whole seconds, rounded to the nearest 5 (the figure is a typical value, not a measurement). */
const roundSeconds = (seconds: number): number => (seconds < 10 ? Math.max(1, Math.round(seconds)) : Math.round(seconds / 5) * 5)

/**
 * How long reading a file takes: a fixed part plus a part per page read from its image. A page read from its
 * text takes milliseconds; a page read from its image is a model call of seconds, so those pages are what make
 * one file slower than another. The check (validation) counts them (`metadata.imagePages`), so a file has its own
 * figure as soon as it is checked; once the image read reports "n of m", `secondsLeft` takes over.
 */
export type ReadTimeModel = { fixedSeconds: number; secondsPerImagePage: number }

/** One finished file: the pages it read from images and its check and read time together. */
export type ReadSample = { imagePages: number; ms: number }

/**
 * Fits the model with the Theil-Sen method (the median of the slopes between pairs of files, then the median
 * intercept), so one file that was retried or stuck behind others does not bend it. Null when there are too few
 * finished files to go on. When no file read pages from images the model is the median time with no growth.
 */
export function fitReadTime(samples: ReadSample[], minSamples = MIN_SAMPLES): ReadTimeModel | null {
  const points = samples
    .filter((sample) => Number.isFinite(sample.ms) && sample.ms > 0 && Number.isInteger(sample.imagePages) && sample.imagePages >= 0)
    .map((sample) => ({ pages: sample.imagePages, seconds: sample.ms / 1000 }))
  if (points.length < minSamples) return null
  const slopes: number[] = []
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const run = points[j].pages - points[i].pages
      if (run !== 0) slopes.push((points[j].seconds - points[i].seconds) / run)
    }
  }
  const secondsPerImagePage = slopes.length ? Math.max(0, median(slopes)) : 0
  const fixedSeconds = Math.max(1, median(points.map((point) => point.seconds - secondsPerImagePage * point.pages)))
  return { fixedSeconds, secondsPerImagePage }
}

/** The usual whole seconds for a file that reads this many pages from images, rounded like every figure shown. */
export function readSecondsFor(model: ReadTimeModel, imagePages: number): number {
  return roundSeconds(model.fixedSeconds + model.secondsPerImagePage * Math.max(0, imagePages))
}

/** Pages seen read from images while the student watched, and the seconds those pages took. */
export type ReadPace = { pages: number; seconds: number }

/**
 * Seconds still to go while pages are read from images: the pages left at the pace seen on this file, or, before a page
 * has been seen read, at the usual time per page. The pace counts only time while pages were being read, never the
 * queue, the check or a hold for the AI (an earlier pace measured from the upload counted all three; found in review,
 * 2026-12-03). Null when neither pace is known or nothing is left.
 */
export function secondsLeft(pagesLeft: number, seen: ReadPace | null, model: ReadTimeModel | null): number | null {
  if (pagesLeft <= 0) return null
  if (seen && seen.pages > 0 && seen.seconds > 0) return roundSeconds((seen.seconds / seen.pages) * pagesLeft)
  if (model && model.secondsPerImagePage > 0) return roundSeconds(model.secondsPerImagePage * pagesLeft)
  return null
}

/** "a few seconds", "about 20 seconds", "about a minute", "about 2 minutes". */
export function estimateWords(seconds: number): string {
  if (seconds < 10) return 'a few seconds'
  if (seconds < 45) return `about ${seconds} seconds`
  const minutes = Math.round(seconds / 60)
  return minutes <= 1 ? 'about a minute' : `about ${minutes} minutes`
}
