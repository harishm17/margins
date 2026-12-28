import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearDraft, draftKey, markRecallAbandoned, openDraft, parseRecallPayload, readDraft } from './recall-draft'

class FakeStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> {
  private map = new Map<string, string>()
  get length() {
    return this.map.size
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null
  }
  getItem(key: string) {
    return this.map.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.map.set(key, value)
  }
  removeItem(key: string) {
    this.map.delete(key)
  }
}

/** A draft as an older version of the page left it in the tab. */
const store = (storage: FakeStorage, cardKey: string, draft: { text: string; abandoned: boolean; voice: boolean }) =>
  storage.setItem(draftKey('t1', cardKey), JSON.stringify(draft))

test('a stored draft is read back until the answer is graded', () => {
  const storage = new FakeStorage()
  assert.deepEqual(readDraft(storage, 't1', 'o0'), { text: '', abandoned: false, voice: false, open: false })
  store(storage, 'o0', { text: 'A hash table maps keys', abandoned: false, voice: false })
  assert.deepEqual(readDraft(storage, 't1', 'o0'), { text: 'A hash table maps keys', abandoned: false, voice: false, open: true })
  clearDraft(storage, 't1', 'o0')
  assert.equal(readDraft(storage, 't1', 'o0').open, false)
})

test('opening the reader abandons every open card of the topic and no other', () => {
  const storage = new FakeStorage()
  openDraft(storage, 't1', 'o0')
  store(storage, 'o1', { text: 'something', abandoned: false, voice: true })
  openDraft(storage, 't2', 'o0')
  assert.equal(markRecallAbandoned(storage, 't1'), 2)
  assert.equal(readDraft(storage, 't1', 'o0').abandoned, true)
  // The text and the voice flag survive.
  assert.deepEqual(readDraft(storage, 't1', 'o1'), { text: 'something', abandoned: true, voice: true, open: true })
  assert.equal(readDraft(storage, 't2', 'o0').abandoned, false)
})

test('a damaged draft reads as empty', () => {
  const storage = new FakeStorage()
  storage.setItem(draftKey('t1', 'o0'), '{not json')
  assert.equal(readDraft(storage, 't1', 'o0').open, false)
  storage.setItem(draftKey('t1', 'o0'), JSON.stringify({ text: 5, abandoned: 'yes' }))
  assert.deepEqual(readDraft(storage, 't1', 'o0'), { text: '', abandoned: false, voice: false, open: true })
})

test('a server draft is read back as text and voice, and anything else is not a draft', () => {
  assert.deepEqual(parseRecallPayload({ text: 'hello', voice: true }), { text: 'hello', voice: true })
  assert.deepEqual(parseRecallPayload({ text: 'hello' }), { text: 'hello', voice: false })
  assert.equal(parseRecallPayload({ voice: true }), null)
  assert.equal(parseRecallPayload('text'), null)
  assert.equal(parseRecallPayload(null), null)
})
