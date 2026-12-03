/**
 * What the upload list says about files on their way, and SW7's rule for its estimates. Pure, so the rule has unit tests
 * (uploads.test.ts); the workflows collect the moments.
 */

export type Row = { name: string; status: string }
/** The upload list at one moment, `at` ms after the files were chosen. */
export type Moment = { at: number; rows: Row[]; cutOff: string[] }
/** One upload being watched; `earlierDone` when other files had finished before it, so a typical time was known. */
export type Watched = { file: string; earlierDone: boolean; moments: Moment[] }

/** Statuses of a file still on its way: "Uploading 40%", "Reading pages, step 2 of 3, ...". */
const BUSY = /Uploading|step \d of \d/

/** Whether a status is final: ready, or a problem the row explains. */
export const settled = (status: string) => status !== '' && !BUSY.test(status)

/** "a few seconds" (counted as 10), "about a minute", "about 35 seconds", "about 3 minutes", in seconds. */
function wordsSeconds(words: string): number | null {
  if (words === 'a few seconds') return 10
  if (words === 'about a minute') return 60
  const match = /^about (\d+) (seconds|minutes)$/.exec(words)
  return match ? Number(match[1]) * (match[2] === 'minutes' ? 60 : 1) : null
}

/**
 * The estimate in a status, in seconds, or null: the usual time for the whole file ("usually about 35 seconds", counted
 * from the start) or, while pages are read from images, the time left at the file's pace ("about 40 seconds left",
 * counted from that moment).
 */
export function estimate(status: string): { seconds: number; from: 'start' | 'now' } | null {
  const usual = /usually (a few seconds|about a minute|about \d+ (?:seconds|minutes))/.exec(status)
  const usualSeconds = usual ? wordsSeconds(usual[1]) : null
  if (usualSeconds !== null) return { seconds: usualSeconds, from: 'start' }
  const left = /(a few seconds|about a minute|about \d+ (?:seconds|minutes)) left/.exec(status)
  const leftSeconds = left ? wordsSeconds(left[1]) : null
  return leftSeconds !== null ? { seconds: leftSeconds, from: 'now' } : null
}

/** The estimate's seconds alone (see `estimate`). */
export const estimateSeconds = (status: string): number | null => estimate(status)?.seconds ?? null

/**
 * SW7's estimate rule for one watched upload: an estimate, once shown, is kept to within twice its time (from the start
 * for a usual time, from the moment it was shown for a time left) or the status says the file is taking longer than usual; and a wait of more than 10 s shows one once earlier files have finished (before
 * then there is nothing to estimate from).
 */
export function estimateProblems({ file, earlierDone, moments }: Watched): string[] {
  const statuses = moments.map((moment) => ({ at: moment.at, status: moment.rows.find((row) => row.name.includes(file))?.status ?? '' }))
  const done = statuses.find((entry) => settled(entry.status))
  if (!done) return [`${file}: never finished`]
  const shown = statuses.flatMap((entry) => {
    const said = estimate(entry.status)
    return said ? [{ ...said, at: entry.at }] : []
  })[0]
  const seconds = Math.round(done.at / 1000)
  if (!shown) return earlierDone && done.at > 10_000 ? [`${file}: no estimate during a ${seconds} s wait`] : []
  const saidLate = statuses.some((entry) => /taking longer than usual/.test(entry.status))
  const took = Math.round((done.at - (shown.from === 'now' ? shown.at : 0)) / 1000)
  const what = shown.from === 'now' ? `about ${shown.seconds} s left` : `about ${shown.seconds} s`
  if (took > 2 * shown.seconds && !saidLate) return [`${file}: said ${what}, took ${took} s and never said it was late`]
  return []
}
