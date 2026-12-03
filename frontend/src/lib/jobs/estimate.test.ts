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

test('seconds left follow the pages left at the pace so far', () => {
  const table: [number, number, number, number | null][] = [
    // done, total, elapsed seconds, left
    [0, 40, 12, null],
    [10, 40, 30, 90],
    [39, 40, 60, 2],
    [40, 40, 90, null],
  ]
  for (const [done, total, elapsed, left] of table) assert.equal(secondsLeft(done, total, elapsed), left, `${done} of ${total}`)
})
