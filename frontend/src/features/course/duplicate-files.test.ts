import assert from 'node:assert/strict'
import test from 'node:test'
import { splitDuplicates } from './duplicate-files'

const known = [
  { id: 'a', filename: 'notes.pdf', sizeBytes: 1000 },
  { id: 'b', filename: 'syllabus.pdf', sizeBytes: 50 },
]

test('a file with the name and size of one in the course is a duplicate, and says which', () => {
  const { fresh, duplicates } = splitDuplicates([{ name: 'notes.pdf', size: 1000 }, { name: 'book.pdf', size: 9 }], known)
  assert.deepEqual(fresh.map((f) => f.name), ['book.pdf'])
  assert.equal(duplicates.length, 1)
  assert.deepEqual(duplicates[0].matches.map((m) => m.id), ['a'])
})

// Picked together, the copy matched no file in the course, so Replace reported it "Replaced" and kept both (review of PR 133).
test('a file picked twice is used once, whether or not the course has it', () => {
  const twice = (name: string, size: number) => [{ name, size }, { name, size }]
  const { fresh, duplicates, repeated } = splitDuplicates([...twice('new.pdf', 5), ...twice('notes.pdf', 1000)], known)
  assert.deepEqual(fresh.map((f) => f.name), ['new.pdf'])
  assert.deepEqual(duplicates.map((d) => [d.file.name, d.matches.map((m) => m.id)]), [['notes.pdf', ['a']]])
  assert.deepEqual(repeated.map((f) => f.name), ['new.pdf', 'notes.pdf'])
})
