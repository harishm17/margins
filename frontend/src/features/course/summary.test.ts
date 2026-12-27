import test from 'node:test'
import assert from 'node:assert/strict'
import {
  courseSummary,
  fileProblem,
  imageReadProgress,
  needsWorkOrder,
  pagesNotReadNote,
  problemMessage,
  reviewTiming,
} from './summary'

const counts = (strong: number) => ({ none: 0, learning: 0, getting: 0, strong })

test('files are checked by extension and size', () => {
  assert.equal(fileProblem({ name: 'Notes.PDF', size: 1000 }, 25), null)
  assert.equal(fileProblem({ name: 'slides.pptx', size: 1000 }, 25), null)
  assert.equal(fileProblem({ name: 'notes.txt', size: 1000 }, 25), 'type')
  assert.equal(fileProblem({ name: 'noextension', size: 1000 }, 25), 'type')
  assert.equal(fileProblem({ name: 'a.pdf', size: 0 }, 25), 'empty')
  assert.equal(fileProblem({ name: 'a.pdf', size: 26 * 1024 * 1024 }, 25), 'size')
  assert.equal(fileProblem({ name: 'a.pdf', size: 25 * 1024 * 1024 }, 25), null)
  assert.equal(problemMessage('size', 25), 'Files can be up to 25 MB.')
})

test('review timing says due today or when the next review is', () => {
  const now = Date.parse('2026-10-20T15:00:00Z')
  assert.deepEqual(reviewTiming('2026-10-20T20:00:00Z', now), { due: true, text: 'Due today' })
  assert.deepEqual(reviewTiming('2026-10-17T15:00:00Z', now), { due: true, text: 'Due 3 days ago' })
  assert.deepEqual(reviewTiming('2026-10-24T12:00:00Z', now), { due: false, text: 'Next review in 4 days' })
  assert.equal(reviewTiming(null, now), null)
})

test('"Needs work" puts due topics first, then the lowest mastery, not started included', () => {
  const now = Date.parse('2026-10-20T12:00:00Z')
  const topics = [
    { id: 'a', mastery: 0.9, dueAt: null, orderIndex: 0 },
    { id: 'b', mastery: 0.5, dueAt: '2026-10-25T00:00:00Z', orderIndex: 1 },
    { id: 'c', mastery: null, dueAt: null, orderIndex: 2 },
    { id: 'd', mastery: 0.7, dueAt: '2026-10-19T00:00:00Z', orderIndex: 3 },
  ]
  assert.deepEqual(
    needsWorkOrder(topics, now).map((topic) => topic.id),
    ['d', 'c', 'b', 'a']
  )
})


test('the image-reading stage carries its count; other stages do not', () => {
  assert.deepEqual(imageReadProgress('reading_images:3/40'), { done: 3, total: 40 })
  assert.deepEqual(imageReadProgress('reading_images:9/4'), { done: 4, total: 4 })
  assert.equal(imageReadProgress('chunking'), null)
  assert.equal(imageReadProgress('reading_images:0/0'), null)
  assert.equal(imageReadProgress(null), null)
})

test('pages that could not be read from images are listed, a few at most', () => {
  assert.equal(pagesNotReadNote([]), null)
  assert.match(pagesNotReadNote([2]) ?? '', /^Page 2 couldn't be read from its image/)
  assert.match(pagesNotReadNote([1, 2, 3, 4, 5, 6, 7, 8, 9]) ?? '', /^Pages 1, 2, 3, 4, 5, 6, 7, 8, \.\.\. couldn't/)
})
