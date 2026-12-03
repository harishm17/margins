import assert from 'node:assert/strict'
import test from 'node:test'
import { fitReadTime, readSecondsFor, secondsLeft } from './estimate'

/** A finished file: the pages it read from images and its check and read time in seconds. */
const file = (imagePages: number, seconds: number) => ({ imagePages, ms: seconds * 1000 })

test('files that read no pages from images take the median time, and so does any count when none did', () => {
  const model = fitReadTime([file(0, 20), file(0, 30), file(0, 40), file(0, 25), file(0, 100)])
  assert.ok(model)
  assert.equal(readSecondsFor(model, 0), 30)
  assert.equal(readSecondsFor(model, 12), 30)
})

test('a file with more pages to read from images gets a longer time: a fixed part plus a part per page', () => {
  // 10 s fixed and 4 s per page, with one file that was stuck behind others (it must not bend the line).
  const model = fitReadTime([file(1, 14), file(2, 18), file(4, 26), file(6, 34), file(8, 42), file(5, 200)])
  assert.ok(model)
  const table: [number, number][] = [
    [0, 10],
    [3, 20],
    [20, 90],
  ]
  for (const [pages, expected] of table) assert.equal(readSecondsFor(model, pages), expected, `${pages} pages`)
})

test('too few finished files give no model rather than a guess', () => {
  assert.equal(fitReadTime([file(1, 10), file(2, 20)]), null)
  assert.equal(fitReadTime([]), null)
})

test('seconds left follow the pace seen on the file, then the usual time per page', () => {
  const usual = { fixedSeconds: 8, secondsPerImagePage: 4 }
  const table: [string, number, { pages: number; seconds: number } | null, typeof usual | null, number | null][] = [
    // case, pages left, pace seen, model, seconds left
    ['seen pace', 30, { pages: 10, seconds: 30 }, usual, 90],
    ['one page left', 1, { pages: 39, seconds: 78 }, usual, 2],
    // An hour-long hold before the read must not stretch the estimate: the pace counts only pages seen read.
    ['nothing seen yet: usual per page', 30, null, usual, 120],
    ['no page seen in a whole second yet', 30, { pages: 3, seconds: 0 }, usual, 120],
    ['nothing known', 30, null, null, null],
    ['nothing left', 0, { pages: 40, seconds: 90 }, usual, null],
  ]
  for (const [name, pagesLeft, seen, model, left] of table) assert.equal(secondsLeft(pagesLeft, seen, model), left, name)
})
