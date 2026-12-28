/**
 * The pure parts of useServerDraft: the cache-against-server merge rule, the debounce scheduler and
 * the save engine (conflicts, offline, clear, flush), run against a fake clock and a fake server.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFetchTransport, createSessionCache } from '@/lib/drafts/draft-client'
import { MAX_DRAFT_BYTES } from '@/lib/drafts/draft-contract'
import {
  createDraftEngine,
  mergeDraft,
  type CacheEntry,
  type DeleteResult,
  type GetResult,
  type PutResult,
  type SyncSnapshot,
  type Timers,
} from '@/lib/drafts/draft-sync'

// ---- A fake clock ----

function fakeClock() {
  let now = 1_000_000
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  const timers: Timers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++
      pending.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
  }
  return {
    timers,
    pendingCount: () => pending.size,
    /** Moves time forward, firing timers in order, letting promises settle between them. */
    async advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
        await settle()
      }
      now = end
    },
  }
}
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

// ---- The merge rule ----

const entry = (over: Partial<CacheEntry> = {}): CacheEntry => ({ value: { text: 'cache' }, version: 2, last: 2, editedAt: 5000, dirty: true, ...over })
const server = (over: Partial<{ payload: unknown; version: number; updatedAtMs: number }> = {}) => ({ payload: { text: 'server' }, version: 3, updatedAtMs: 4000, ...over })

test('newer of cache and server wins', () => {
  // The cache has unsaved edits made after the server's draft was written: the cache wins.
  assert.deepEqual(mergeDraft(entry({ editedAt: 5000 }), server({ updatedAtMs: 4000 })), { take: 'cache' })
  // The server's draft is newer than the cache's edits: the server wins and says edits were lost.
  assert.deepEqual(mergeDraft(entry({ editedAt: 3000 }), server({ updatedAtMs: 4000 })), { take: 'server', draft: server(), lostLocal: true })
  // A tie goes to the server.
  assert.equal(mergeDraft(entry({ editedAt: 4000 }), server({ updatedAtMs: 4000 })).take, 'server')
})

test('merge: server only, cache only, clean cache, cleared elsewhere, tombstone', () => {
  assert.equal(mergeDraft(null, server()).take, 'server')
  assert.equal(mergeDraft(null, null).take, 'none')
  // Unsaved edits and a server with nothing: write them (the draft expired, or this is the first save).
  assert.deepEqual(mergeDraft(entry(), null), { take: 'cache' })
  // A saved cache is only a copy: the server wins, even over a newer clock.
  const clean = mergeDraft(entry({ dirty: false, editedAt: 99_000 }), server())
  assert.ok(clean.take === 'server' && clean.lostLocal === false)
  // A saved cache and no server draft: it was cleared on another device.
  assert.equal(mergeDraft(entry({ dirty: false }), null).take, 'none')
  assert.equal(mergeDraft(entry({ tombstone: true, dirty: false }), server()).take, 'delete')
  // The same finished answer, with its keys in the database's order, is still the one to delete: its save landed as 3 unheard.
  const finished = entry({ last: 4, tombstone: true, keepNewer: true, dirty: false, value: { answers: { b: 1, a: [2, 1] }, index: 3 } })
  assert.equal(mergeDraft(finished, server({ payload: { index: 3, answers: { a: [2, 1], b: 1 } } })).take, 'delete')
  assert.equal(mergeDraft(finished, server({ payload: { index: 3, answers: { a: [1, 2], b: 1 } } })).take, 'server')
})

// ---- The debouncer ----

// ---- The engine ----

type Put = { payload: unknown; version: number; keepalive: boolean }
function harness(opts: { cached?: CacheEntry | null; get?: GetResult; parse?: (raw: unknown) => unknown | null } = {}) {
  const clock = fakeClock()
  const log: { puts: Put[]; deletes: number; gets: number; snapshots: SyncSnapshot[] } = { puts: [], deletes: 0, gets: 0, snapshots: [] }
  let cached: CacheEntry | null = opts.cached ?? null
  const script = {
    get: (opts.get ?? { kind: 'ok', draft: null, version: 0 }) as GetResult | Promise<GetResult>,
    put: [] as PutResult[],
    del: [] as DeleteResult[],
    gate: null as Promise<void> | null,
    putDefault: (v: number): PutResult => ({ kind: 'saved', version: v + 1, updatedAtMs: clock.timers.now() }),
  }
  const engine = createDraftEngine({
    timers: clock.timers,
    parse: opts.parse,
    cache: { read: () => cached, write: (e) => void (cached = e) },
    onChange: (s) => log.snapshots.push(s),
    transport: {
      get: async () => (log.gets++, script.get),
      put: async (payload, { version }, o) => {
        log.puts.push({ payload, version, keepalive: o.keepalive })
        if (script.gate) await script.gate
        return script.put.shift() ?? script.putDefault(version)
      },
      delete: async () => (log.deletes++, script.del.shift() ?? { kind: 'ok', version: 0 }),
    },
  })
  const last = () => log.snapshots[log.snapshots.length - 1]
  return { clock, log, script, engine, last, cache: () => cached }
}

test('engine: edits are saved after 800 ms of quiet, in one request, with the version', async () => {
  const h = harness({ get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 4, updatedAtMs: 10 }, version: 4 } })
  await h.engine.start()
  h.engine.set({ text: 'ab' })
  h.engine.set({ text: 'abc' })
  assert.equal(h.last().status, 'saving')
  await h.clock.advance(799)
  assert.equal(h.log.puts.length, 0)
  await h.clock.advance(1)
  assert.deepEqual(h.log.puts, [{ payload: { text: 'abc' }, version: 4, keepalive: false }])
  assert.equal(h.last().status, 'saved')
  // The next save carries the version the server returned.
  h.engine.set({ text: 'abcd' })
  await h.clock.advance(800)
  assert.equal(h.log.puts[1].version, 5)
})

test('engine: an edit made while a save is in flight is saved next, not lost', async () => {
  const h = harness()
  await h.engine.start()
  let release!: () => void
  h.script.gate = new Promise<void>((r) => (release = r))
  h.engine.set({ text: 'one' })
  await h.clock.advance(800) // request one is now open
  h.engine.set({ text: 'two' })
  h.script.gate = null
  release()
  await h.clock.advance(800) // its timer fires while request one is still open and does nothing
  await h.clock.advance(800) // request one finished and set the timer again
  assert.deepEqual(h.log.puts.map((p) => [(p.payload as { text: string }).text, p.version]), [['one', 0], ['two', 1]])
  assert.equal(h.last().status, 'saved')
})

test('engine: a stale version where the other tab is newer takes the server and reports the conflict', async () => {
  const h = harness({ get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 1, updatedAtMs: 10 }, version: 1 } })
  await h.engine.start()
  h.script.put.push({ kind: 'conflict', draft: { payload: { text: 'from other tab' }, version: 2, updatedAtMs: h.clock.timers.now() + 5000 }, version: 2 })
  h.engine.set({ text: 'mine' })
  await h.clock.advance(800)
  assert.deepEqual(h.last().value, { text: 'from other tab' })
  assert.equal(h.last().conflict, 'server_won')
  assert.equal(h.last().status, 'saved')
  assert.equal(h.log.puts.length, 1)
  // The next edit clears the notice and builds on the server's version.
  h.engine.set({ text: 'from other tab, plus' })
  assert.equal(h.last().conflict, null)
  await h.clock.advance(800)
  assert.equal(h.log.puts[1].version, 2)
})

test('failed save: goes offline, keeps the text in the cache, retries with backoff and then syncs', async () => {
  const h = harness()
  await h.engine.start()
  h.script.put.push({ kind: 'offline' }, { kind: 'offline' })
  h.engine.set({ text: 'typed on the train' })
  await h.clock.advance(800)
  assert.equal(h.last().status, 'offline')
  assert.equal((h.cache() as CacheEntry).dirty, true)
  assert.deepEqual(h.last().value, { text: 'typed on the train' })
  await h.clock.advance(1999)
  assert.equal(h.log.puts.length, 1)
  await h.clock.advance(1) // first retry at 2 s: fails again
  assert.equal(h.log.puts.length, 2)
  assert.equal(h.last().status, 'offline')
  await h.clock.advance(3999)
  assert.equal(h.log.puts.length, 2)
  await h.clock.advance(1) // second retry at 4 s: succeeds
  assert.equal(h.log.puts.length, 3)
  assert.equal(h.last().status, 'saved')
  assert.equal((h.cache() as CacheEntry).dirty, false)
})

test('an oversized value is stopped before it is sent', async () => {
  const h = harness()
  await h.engine.start()
  h.engine.set({ text: 'x'.repeat(20_000) })
  await h.clock.advance(800)
  assert.equal(h.log.puts.length, 0)
  assert.deepEqual([h.last().status, h.last().error], ['error', 'too_large'])
  assert.equal((h.cache() as CacheEntry).dirty, true)
})

test('a refused quiz draft (taken today) is reported with when it opens', async () => {
  const h = harness()
  await h.engine.start()
  h.script.put.push({ kind: 'refused', opensAt: '2026-11-03T08:00:00.000Z' })
  h.engine.set({ answers: {}, index: 0 })
  await h.clock.advance(800)
  assert.deepEqual(h.last().refused, { opensAt: '2026-11-03T08:00:00.000Z' })
  assert.equal(h.last().status, 'error')
})

test('pagehide: unsaved edits go out at once with keepalive', async () => {
  const h = harness()
  await h.engine.start()
  h.engine.set({ text: 'closing the tab' })
  h.engine.flushKeepalive()
  await settle()
  assert.deepEqual(h.log.puts, [{ payload: { text: 'closing the tab' }, version: 0, keepalive: true }])
  await h.clock.advance(5000)
  assert.equal(h.log.puts.length, 1, 'the debounce timer was cancelled')
})

test('clear deletes on the server, cancels pending saves, and a failed delete is retried', async () => {
  const h = harness({ get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 1, updatedAtMs: 1 }, version: 1 } })
  await h.engine.start()
  h.engine.set({ text: 'about to submit' })
  h.script.del.push({ kind: 'offline' })
  await h.engine.clear()
  assert.equal(h.log.puts.length, 0, 'the pending save never goes out')
  assert.equal(h.last().value, null)
  assert.equal(h.last().status, 'offline')
  assert.equal((h.cache() as CacheEntry).tombstone, true)
  await h.clock.advance(2000)
  assert.equal(h.log.deletes, 2)
  assert.equal(h.last().status, 'saved')
  assert.equal(h.cache(), null)
})

/** The browser's own transport and cache against a server with one draft. `tab()` is a page in this tab, `phone()` one on another device. */
function world() {
  const clock = fakeClock()
  const w = {
    /** As draft-store.ts keeps it: a cleared draft is a row without a payload, and its version goes on. */
    row: null as { payload: unknown; version: number; updatedAt: string } | null,
    draft: () => (w.row?.payload ? w.row : null),
    deleteFails: false,
    replyLost: false,
    slowGet: null as Promise<void> | null,
    held: {} as Record<string, Promise<void> | undefined>,
    slowReply: {} as Record<string, Promise<void> | undefined>,
  }
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
  const answer = (url: string, init?: RequestInit) => {
    const at = w.row?.version ?? 0
    const updatedAt = new Date(clock.timers.now()).toISOString()
    if (init?.method === 'PUT') {
      const { payload, version, through } = JSON.parse(String(init.body)) as { payload: unknown; version: number; through: number }
      if (at !== version) return reply(409, { error: { details: { code: 'STALE_VERSION', draft: w.draft(), version: at } } })
      w.row = { payload, version: Math.max(at, through) + 1, updatedAt }
      return w.replyLost ? reply(503, {}) : reply(200, { draft: w.row })
    }
    if (init?.method === 'DELETE') {
      if (w.deleteFails) return reply(503, {})
      const query = new URL(url, 'http://test').searchParams
      const through = Number(query.get('through') ?? 0)
      const meant = query.has('version') ? at === Number(query.get('version')) : !query.has('through') || at <= through
      if (w.draft() && !meant) return reply(200, { ok: true, deleted: false, kept: true, version: at })
      const deleted = w.draft() !== null
      if (deleted || through > at) w.row = { payload: null, version: Math.max(at, through) + 1, updatedAt }
      return reply(200, { ok: true, deleted, kept: false, version: w.row?.version ?? 0 })
    }
    return reply(200, { draft: w.draft(), version: at })
  }
  const server = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    // The next request of a held method reaches the server late; that of a slow one is answered late.
    const { [method]: held } = w.held
    const { [method]: slow } = w.slowReply
    delete w.held[method]
    delete w.slowReply[method]
    if (held) await held
    const response = answer(url, init)
    if (method === 'GET' && w.slowGet) await w.slowGet
    if (slow) await slow
    return response
  }
  const device = () => {
    const data = new Map<string, string>()
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) }
    return () => {
      const page = {
        shows: null as unknown,
        status: '',
        engine: createDraftEngine({
          timers: clock.timers,
          transport: createFetchTransport({ surface: 'recall', key: 't:all', projectId: 'p' }, server),
          cache: createSessionCache('recall', 't:all', storage),
          onChange: (s) => void Object.assign(page, { shows: s.value, status: s.status }),
        }),
        async write(text: string) {
          page.engine.set({ text })
          await clock.advance(800)
          await flushed()
        },
        leave() {
          page.engine.flushKeepalive()
          page.engine.dispose()
        },
      }
      return page
    }
  }
  return Object.assign(w, { tab: device(), phone: device(), advance: clock.advance, now: clock.timers.now })
}
/** Replies are read through real Response bodies, which take more than microtasks. */
const flushed = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}
const SENT = { text: 'sent' }
const NEWER = { text: 'sent, and more' }

test('an answer graded after the page was left ends only the draft that page held', async () => {
  for (const since of ['nothing', 'here', 'elsewhere'] as const) {
    const w = world()
    const left = w.tab()
    await left.engine.start()
    left.engine.set(SENT)
    left.leave()
    await flushed()
    if (since !== 'nothing') {
      const next = since === 'here' ? w.tab() : w.phone()
      await next.engine.start()
      await next.write(NEWER.text)
      next.leave()
    }
    await left.engine.clear()
    const back = w.tab()
    await back.engine.start()
    const kept = since === 'nothing' ? null : NEWER
    assert.deepEqual([w.draft()?.payload ?? null, back.shows], [kept, kept], since)
  }

  // Typed on the next page and not saved yet, so only this tab's cache has it. Then the browser ends the page.
  const w = world()
  const left = w.tab()
  await left.engine.start()
  left.engine.set(SENT)
  left.leave()
  await flushed()
  const next = w.tab()
  await next.engine.start()
  await w.advance(50)
  next.engine.set(NEWER)
  await left.engine.clear()
  next.engine.dispose()
  const back = w.tab()
  await back.engine.start()
  await flushed()
  assert.deepEqual([w.draft()?.payload ?? null, back.shows], [NEWER, NEWER], 'typed and not saved')
})

test('an answer graded after the page was left is not saved again by the next page, which took its text from the cache', async () => {
  // A quick check: the grade was posted, and the student left and came back to the page before the reply.
  for (const at of ['its load', 'its load, the delete still out', 'its save'] as const) {
    const w = world()
    const left = w.tab()
    let load = () => {}
    let arrive = () => {}
    // Left before its own load, the text was never sent, so the next page has to save it.
    if (at === 'its save') w.slowGet = new Promise(() => {})
    const started = left.engine.start()
    if (at !== 'its save') await started
    left.engine.set(SENT)
    left.leave()
    await flushed()
    w.slowGet = at === 'its save' ? null : new Promise((resolve) => (load = resolve))
    if (at === 'its save') w.held.PUT = new Promise((resolve) => (arrive = resolve))
    const next = w.tab()
    void next.engine.start()
    await flushed()
    if (at === 'its load, the delete still out') w.held.DELETE = new Promise((resolve) => (arrive = resolve))
    void left.engine.clear()
    await flushed()
    w.slowGet = null
    load()
    await flushed()
    arrive()
    await flushed()
    await w.advance(60_000)
    await flushed()
    assert.deepEqual([w.draft(), next.shows], [null, null], at)
  }

  // The new page's save has landed and its answer is on the way when the grade arrives. The left page cannot finish the clear: its
  // delete fails, or finds that save too late. The student may also switch to another tab, which sends what is unsaved again.
  for (const how of ['the delete fails', 'hidden, the delete late', 'another device saved'] as const) {
    const w = world()
    const left = w.tab()
    w.slowGet = new Promise(() => {})
    void left.engine.start()
    left.engine.set(SENT)
    left.leave()
    await flushed()
    w.slowGet = null
    let answered = () => {}
    let arrive = () => {}
    const slow = new Promise<void>((resolve) => (answered = resolve))
    if (how === 'another device saved') w.held.PUT = slow
    else w.slowReply.PUT = slow
    const next = w.tab()
    void next.engine.start()
    await flushed()
    if (how === 'the delete fails') w.deleteFails = true
    else w.held.DELETE = new Promise((resolve) => (arrive = resolve))
    void left.engine.clear()
    await flushed()
    w.deleteFails = false
    if (how === 'hidden, the delete late') next.engine.flushKeepalive()
    if (how === 'another device saved') w.row = { payload: NEWER, version: 1, updatedAt: new Date(w.now()).toISOString() }
    await flushed()
    answered()
    await flushed()
    arrive()
    await flushed()
    await w.advance(60_000)
    await flushed()
    const back = w.tab()
    await back.engine.start()
    await flushed()
    const kept = how === 'another device saved' ? NEWER : null
    assert.deepEqual([w.draft()?.payload ?? null, next.shows, next.status, back.shows], [kept, null, 'saved', kept], how)
  }

  // The tab is reloaded while the left page still waits for the answer to its own save.
  const reloaded = world()
  const gone = reloaded.tab()
  await gone.engine.start()
  reloaded.slowReply.PUT = new Promise(() => {})
  gone.engine.set(SENT)
  gone.leave()
  await flushed()
  const open = reloaded.tab()
  await open.engine.start()
  void gone.engine.clear()
  open.leave()
  await flushed()
  const after = reloaded.tab()
  await after.engine.start()
  await flushed()
  assert.deepEqual([reloaded.draft(), after.shows], [null, null], 'reloaded')

  // The same words typed again right after that clear are a new draft, also when the new page's load still brings the old one.
  const again = world()
  const first = again.tab()
  await first.engine.start()
  first.engine.set(SENT)
  first.leave()
  await flushed()
  let load = () => {}
  again.slowGet = new Promise((resolve) => (load = resolve))
  const second = again.tab()
  void second.engine.start()
  await flushed()
  again.slowGet = null
  await first.engine.clear()
  second.engine.set(SENT)
  load()
  await flushed()
  await again.advance(800)
  await flushed()
  assert.deepEqual([again.draft()?.payload ?? null, second.shows], [SENT, SENT], 'typed again')

  // The new page shows what another device saved since: that is not the graded text and stays on the screen.
  const other = world()
  const before = other.tab()
  await before.engine.start()
  before.engine.set(SENT)
  before.leave()
  await flushed()
  await other.advance(50)
  const phone = other.phone()
  await phone.engine.start()
  await phone.write(NEWER.text)
  const showing = other.tab()
  await showing.engine.start()
  other.held.DELETE = new Promise(() => {})
  void before.engine.clear()
  showing.engine.flushKeepalive()
  showing.engine.set(showing.shows)
  await other.advance(800)
  await flushed()
  assert.deepEqual([other.draft()?.payload ?? null, showing.shows], [NEWER, NEWER], 'another device')

  // What the student has typed there since is saved, also when the clock was set back and the cache takes the clear for the later one.
  const w = world()
  const left = w.tab()
  await left.engine.start()
  left.engine.set(SENT)
  left.leave()
  await flushed()
  const next = w.tab()
  await next.engine.start()
  next.engine.set(NEWER)
  await left.engine.clear()
  await w.advance(800)
  await flushed()
  assert.deepEqual([w.draft()?.payload ?? null, next.shows], [NEWER, NEWER], 'typed since')
})

test('text typed again right after a clear is a new draft, also when it is the same text or the page is reloaded at once', async () => {
  // It was lost three ways. The save that was out when the box was cleared arrived after the new text was typed, so it looked newer.
  // The delete arrived after the new text was saved. And without a reload, a clear that waited for a save took the new text too.
  // The same text was taken for the save before the clear, so it was numbered within the clear's reach.
  for (const again of [NEWER, SENT]) {
    for (const late of ['PUT', 'DELETE'] as const) {
      const w = world()
      const page = w.tab()
      await page.engine.start()
      if (late === 'DELETE') await page.write(SENT.text)
      let arrive = () => {}
      w.held[late] = new Promise((resolve) => (arrive = resolve))
      if (late === 'PUT') await page.write(SENT.text)
      void page.engine.clear()
      // The delete is on its way before the student types.
      if (late === 'DELETE') await flushed()
      page.engine.set(again)
      page.leave()
      await flushed()
      await w.advance(50)
      const back = w.tab()
      if (late === 'PUT') arrive()
      await flushed()
      await back.engine.start()
      arrive()
      await flushed()
      assert.deepEqual([w.draft()?.payload ?? null, back.shows], [again, again], `late ${late}, ${again.text}`)
    }

    const w = world()
    const page = w.tab()
    await page.engine.start()
    let arrive = () => {}
    w.held.PUT = new Promise((resolve) => (arrive = resolve))
    await page.write(SENT.text)
    const cleared = page.engine.clear()
    page.engine.set(again)
    arrive()
    await cleared
    await w.advance(800)
    await flushed()
    assert.deepEqual([w.draft()?.payload ?? null, page.shows], [again, again], again.text)

    // Both late: the save and the delete of a page that has gone arrive after the next page saved.
    const both = world()
    const gone = both.tab()
    await gone.engine.start()
    let arriveBoth = () => {}
    both.held.PUT = both.held.DELETE = new Promise((resolve) => (arriveBoth = resolve))
    await gone.write(SENT.text)
    void gone.engine.clear()
    gone.leave()
    const next = both.tab()
    void next.engine.start()
    next.engine.set(again)
    await flushed()
    arriveBoth()
    await flushed()
    assert.deepEqual(both.draft()?.payload ?? null, again, `both late, ${again.text}`)
  }
})

test('the same text found on the server is not taken for saved while a clear can still take it', async () => {
  // The old draft is on the server, its delete is on the way, and the student has typed the same words again. "Saved" showed, and
  // then the delete arrived. The page meets the old draft in the first load, or in the conflict its own save runs into. The clear
  // can also be that of the page before, whose answer was graded after it was left.
  for (const met of ['load', 'load, cleared by the page before', 'conflict'] as const) {
    const w = world()
    let page = w.tab()
    await page.engine.start()
    w.replyLost = met === 'conflict'
    await page.write(SENT.text)
    w.replyLost = false
    let loaded = () => {}
    const before = page
    if (met !== 'conflict') {
      page.engine.set(NEWER)
      page.engine.set(SENT)
      page.leave()
      await flushed()
      w.slowGet = new Promise((resolve) => (loaded = resolve))
      page = w.tab()
      void page.engine.start()
    }
    let arrive = () => {}
    w.held.DELETE = new Promise((resolve) => (arrive = resolve))
    void (met === 'load' || met === 'conflict' ? page : before).engine.clear()
    if (met === 'load') page.engine.flushKeepalive()
    await flushed()
    page.engine.set(SENT)
    loaded()
    await flushed()
    await w.advance(800)
    await flushed()
    arrive()
    await flushed()
    assert.deepEqual([w.draft()?.payload ?? null, page.shows], [SENT, SENT], met)
  }
})

test('text typed over several saves that are still out is the one that stays', async () => {
  // Saves were told apart by their text, so the answer to the first confirmed the last one that said the same. And only three were
  // remembered: an older one on the server was taken for another device's, and won by its date.
  for (const arrive of ['all', 'the first two'] as const) {
    const w = world()
    const page = w.tab()
    await page.engine.start()
    let answered = () => {}
    w.slowReply.PUT = new Promise((resolve) => (answered = resolve))
    await page.write(SENT.text)
    // The tab is hidden after each change, which sends it.
    for (const text of ['b', 'c', 'd', 'e', SENT.text]) {
      if (arrive !== 'all' && text !== 'b') w.held.PUT = new Promise(() => {})
      page.engine.set({ text })
      page.engine.flushKeepalive()
      await flushed()
    }
    page.engine.set(NEWER)
    answered()
    await flushed()
    delete w.held.PUT
    await w.advance(1600)
    await flushed()
    assert.deepEqual([w.draft()?.payload ?? null, page.shows], [NEWER, NEWER], arrive)
  }

  // The words that were saved are sent again as the page is left. That is a save of its own, on its way while the next page is
  // typed in, so its later date does not make it newer.
  const w = world()
  const page = w.tab()
  await page.engine.start()
  await page.write(SENT.text)
  page.engine.set(NEWER)
  page.engine.set(SENT)
  let arrive = () => {}
  let read = () => {}
  w.held.PUT = new Promise((resolve) => (arrive = resolve))
  page.leave()
  w.held.GET = new Promise((resolve) => (read = resolve))
  const next = w.tab()
  void next.engine.start()
  next.engine.set(NEWER)
  await w.advance(50)
  arrive()
  await flushed()
  read()
  await flushed()
  assert.deepEqual([w.draft()?.payload ?? null, next.shows], [NEWER, NEWER], 'sent again as the page is left')
})

test('a slow reply to a clear does not cost the text typed since', async () => {
  // It did in two ways. Numbers started again after a clear, so a second delete waiting on a page that was left named the next
  // draft too. And a clear that ends only this page's text compared the draft it found with all that was sent by then.
  for (const how of ['cleared twice', 'only this page'] as const) {
    const w = world()
    const page = w.tab()
    await page.engine.start()
    // The page does not learn that its save landed, so the delete finds a version it did not expect and reads the draft.
    w.replyLost = how === 'only this page'
    await page.write(SENT.text)
    let answered = () => {}
    w.slowReply.DELETE = new Promise((resolve) => (answered = resolve))
    void page.engine.clear({ keepNewer: how === 'only this page' })
    await flushed()
    if (how === 'cleared twice') {
      page.engine.set(SENT)
      void page.engine.clear()
      await flushed()
      page.leave()
      const next = w.tab()
      await next.engine.start()
      await next.write(NEWER.text)
    } else {
      await page.write(NEWER.text)
      page.leave()
      w.replyLost = false
      await w.tab().engine.start()
    }
    answered()
    await flushed()
    await w.advance(60_000)
    const back = w.tab()
    await back.engine.start()
    assert.deepEqual([w.draft()?.payload ?? null, back.shows], [NEWER, NEWER], how)
  }

  // Another device saved text this page never saw, so the clear reads the draft. The page is left while it does, and what that
  // read finds is what the next page has saved since.
  const w = world()
  const page = w.tab()
  await page.engine.start()
  const phone = w.phone()
  await phone.engine.start()
  await phone.write(SENT.text)
  let read = () => {}
  w.held.GET = new Promise((resolve) => (read = resolve))
  void page.engine.clear()
  await flushed()
  page.leave()
  const next = w.tab()
  await next.engine.start()
  await next.write(NEWER.text)
  read()
  await flushed()
  assert.deepEqual([w.draft()?.payload ?? null, next.shows], [NEWER, NEWER], 'left while the draft was read')
})

test('closing the tab while a save is out sends what the student did last: newer text, or that the box was cleared or its answer graded', async () => {
  for (const last of [NEWER, 'cleared', 'graded'] as const) {
    for (const inOrder of [true, false]) {
      const w = world()
      const page = w.tab()
      await page.engine.start()
      let arrive = () => {}
      if (inOrder) w.slowReply.PUT = new Promise(() => {})
      else w.held.PUT = new Promise((resolve) => (arrive = resolve))
      await page.write(SENT.text)
      if (last === NEWER) page.engine.set(last)
      else void page.engine.clear({ keepNewer: last === 'graded' })
      page.leave()
      await flushed()
      arrive()
      await flushed()
      // Text that overtakes the save before it is refused, and is still in this tab's cache.
      if (last === NEWER && !inOrder) continue
      assert.deepEqual(w.draft()?.payload ?? null, last === NEWER ? NEWER : null, `${JSON.stringify(last)}, in order: ${inOrder}`)
    }
  }
})

test('text sent as the page was left and ended on the next visit does not come back when it arrives', async () => {
  // Graded before the draft loaded, it was saved again by that load, and a page left meanwhile did not finish the clear.
  for (const keepNewer of [false, true]) {
    for (const leaves of [false, true]) {
      const w = world()
      const first = w.tab()
      await first.engine.start()
      let arrive = () => {}
      w.held.PUT = new Promise((resolve) => (arrive = resolve))
      first.engine.set(SENT)
      first.leave()
      let load = () => {}
      w.slowGet = new Promise((resolve) => (load = resolve))
      const second = w.tab()
      void second.engine.start()
      void second.engine.clear({ keepNewer })
      if (leaves) second.leave()
      w.slowGet = null
      load()
      await flushed()
      arrive()
      await flushed()
      const back = w.tab()
      await back.engine.start()
      assert.deepEqual([w.draft(), second.shows, back.shows], [null, null, null], `keepNewer ${keepNewer}, leaves ${leaves}`)
    }
  }
})

test('a delete that failed is finished on the next visit, and still leaves newer text alone', async () => {
  for (const left of [true, false]) {
    for (const newer of [false, true]) {
      const w = world()
      const page = w.tab()
      await page.engine.start()
      await page.write(SENT.text)
      if (left) page.leave()
      w.deleteFails = true
      await page.engine.clear({ keepNewer: true })
      if (!left) page.leave()
      w.deleteFails = false
      if (newer) {
        const phone = w.phone()
        await phone.engine.start()
        await phone.write(NEWER.text)
      }
      const back = w.tab()
      await back.engine.start()
      const kept = newer ? NEWER : null
      assert.deepEqual([w.draft()?.payload ?? null, back.shows], [kept, kept], `left ${left}, newer ${newer}`)
    }
  }
})

test('an answer is ended although the page holds an old version of its draft', async () => {
  // The save landed and its reply was lost. The answer can have a few more words, which were not saved.
  for (const answer of [SENT, NEWER]) {
    const lost = world()
    const page = lost.tab()
    await page.engine.start()
    lost.replyLost = true
    await page.write(SENT.text)
    page.engine.set(answer)
    await page.engine.clear({ keepNewer: true })
    assert.equal(lost.draft(), null, `reply lost, ${answer.text}`)
  }

  // The page was left before the save's reply, opened again and left before its draft loaded.
  const twice = world()
  const first = twice.tab()
  await first.engine.start()
  first.engine.set(SENT)
  first.leave()
  await flushed()
  const second = twice.tab()
  void second.engine.start()
  second.leave()
  await second.engine.clear({ keepNewer: true })
  assert.equal(twice.draft(), null, 'left twice')

  // "I don't remember" was graded before the draft loaded.
  const early = world()
  early.row = { payload: SENT, version: 3, updatedAt: new Date(1).toISOString() }
  let load = () => {}
  early.slowGet = new Promise((resolve) => (load = resolve))
  const idk = early.tab()
  void idk.engine.start()
  const cleared = idk.engine.clear({ keepNewer: true })
  early.slowGet = null
  load()
  await cleared
  assert.deepEqual([early.draft(), idk.shows], [null, null], 'graded before the load')
})

test('a tombstone left in the cache is deleted on the next load, whatever the server holds', async () => {
  const h = harness({
    cached: { value: null, version: 1, last: 2, editedAt: 1, dirty: false, tombstone: true },
    get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 1, updatedAtMs: 1 }, version: 1 },
  })
  await h.engine.start()
  assert.equal(h.log.deletes, 1)
  assert.equal(h.last().value, null)
  assert.equal(h.cache(), null)
})

test('engine: a stale version where this edit is newer overwrites with the server version', async () => {
  const h = harness({ get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 1, updatedAtMs: 10 }, version: 1 } })
  await h.engine.start()
  h.script.put.push({ kind: 'conflict', draft: { payload: { text: 'old' }, version: 2, updatedAtMs: 20 }, version: 2 })
  h.engine.set({ text: 'mine' })
  await h.clock.advance(800)
  assert.deepEqual(h.log.puts.map((p) => p.version), [1, 2])
  assert.deepEqual(h.last().value, { text: 'mine' })
  assert.equal(h.last().conflict, null)
})

test('engine: a conflict because the draft was cleared elsewhere writes our edits again, over the cleared one', async () => {
  const h = harness({ get: { kind: 'ok', draft: { payload: { text: 'a' }, version: 3, updatedAtMs: 10 }, version: 3 } })
  await h.engine.start()
  h.script.put.push({ kind: 'conflict', draft: null, version: 4 })
  h.engine.set({ text: 'mine' })
  await h.clock.advance(800)
  assert.deepEqual(h.log.puts.map((p) => p.version), [3, 4])
  assert.equal(h.last().status, 'saved')
})

test('offline while loading: shows the cache, retries the load, then pushes unsaved edits', async () => {
  const h = harness({ cached: entry({ version: 0, dirty: true }), get: { kind: 'offline' } })
  await h.engine.start()
  assert.equal(h.last().status, 'offline')
  assert.deepEqual(h.last().value, { text: 'cache' })
  // Neither typing nor emptying the box before the retry calls it off.
  h.engine.set({ text: 'typed meanwhile' })
  await h.engine.clear()
  h.engine.set({ text: 'typed again' })
  h.script.get = { kind: 'ok', draft: null, version: 0 }
  await h.clock.advance(2000)
  assert.equal(h.log.gets, 2)
  assert.deepEqual(h.log.puts.map((p) => p.payload), [{ text: 'typed again' }])
  assert.equal(h.last().status, 'saved')
})

test('back online and visible again at once: the slower of the two loads does not replace what the first one settled', async () => {
  const h = harness({ get: { kind: 'offline' } })
  await h.engine.start()
  let slow!: (result: GetResult) => void
  h.script.get = new Promise<GetResult>((resolve) => (slow = resolve))
  h.engine.retryNow()
  h.script.get = { kind: 'ok', draft: server({ payload: { text: 'saved' } }), version: 3 }
  h.engine.retryNow()
  await settle()
  slow({ kind: 'ok', draft: null, version: 0 })
  await settle()
  assert.deepEqual([h.last().value, h.last().status], [{ text: 'saved' }, 'saved'])
})

test('a rejected save (too large, invalid) is an error, not retried, and the next edit tries again', async () => {
  const h = harness()
  await h.engine.start()
  h.script.put.push({ kind: 'rejected', reason: 'rejected' })
  h.engine.set({ text: 'x' })
  await h.clock.advance(800)
  assert.equal(h.last().status, 'error')
  await h.clock.advance(60_000)
  assert.equal(h.log.puts.length, 1)
  h.engine.set({ text: 'xy' })
  await h.clock.advance(800)
  assert.equal(h.log.puts.length, 2)
  assert.equal(h.last().status, 'saved')
  // Too large is found here, with no request.
  h.engine.set({ text: 'x'.repeat(MAX_DRAFT_BYTES) })
  await h.clock.advance(800)
  assert.deepEqual([h.last().error, h.log.puts.length], ['too_large', 2])
  h.engine.set({ text: 'shorter' })
  await h.clock.advance(800)
  assert.deepEqual([h.last().status, h.log.puts.length], ['saved', 3])
})
