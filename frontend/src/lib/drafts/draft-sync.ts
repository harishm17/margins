/**
 * The logic behind useServerDraft (spec §18.7), with no React, fetch or storage in it so it can be
 * tested with a fake clock: the merge rule for cache against server, and the engine that debounces,
 * saves one request at a time, settles conflicts and survives being offline.
 *
 * The sessionStorage cache is only a cache: it holds the latest value even when the server cannot be
 * reached, and it is read once at start to be compared with the server by `mergeDraft`. Once the
 * server has answered it is a copy, never the source of truth.
 *
 * The server counts a draft's version on when it is cleared (draft-store.ts), so a number never means two drafts: a save or a
 * delete that arrives late, from this page or one that is gone, names a version that is past and does nothing.
 */

import { DRAFT_DEBOUNCE_MS, DRAFT_MAX_WAIT_MS, MAX_DRAFT_BYTES, payloadBytes } from './draft-contract'

export type SyncStatus = 'loading' | 'saved' | 'saving' | 'offline' | 'error'
/** Why status is 'error': the size check or the server refused this content for good. Changing it may fix it. */
export type SyncError = 'too_large' | 'rejected'

/** What the cache holds for one draft. */
export type CacheEntry = {
  value: unknown
  /** The server version this value was last known to be based on, a cleared draft's included; 0 when there never was one. */
  version: number
  /** When the student last changed it (client clock, ms). */
  editedAt: number
  /** Changed since the last save the server confirmed. */
  dirty: boolean
  /** The student cleared it (submitted) and the server has not confirmed the delete yet. */
  tombstone?: boolean
  /** With a tombstone: only the draft at `version`, or one that holds exactly `value`, is to be deleted. Any other is newer and stays. */
  keepNewer?: boolean
  /** Values this tab sent whose save was not confirmed, oldest first. One of them on the server is our own older text, whatever its date. */
  sent?: unknown[]
}

export type ServerDraft = { payload: unknown; version: number; updatedAtMs: number }

export type Merge =
  | { take: 'none' }
  | { take: 'server'; draft: ServerDraft; lostLocal: boolean }
  | { take: 'cache' }
  | { take: 'delete' }

/** The database returns an object's keys in its own order, so the order says nothing. */
const inKeyOrder = (_key: string, value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a, inKeyOrder) === JSON.stringify(b, inKeyOrder)
const among = (values: unknown[] | undefined, value: unknown) => !!values?.some((one) => sameJson(one, value))

/**
 * Which side of a cache entry and the server's draft wins at start.
 * - No cache: the server's draft, if any.
 * - Tombstone: the student cleared it; delete it on the server too, unless it is limited to what was cleared (`keepNewer`) and
 *   the server holds something else.
 * - Saved cache: the server is the truth (a saved cache with the server's draft gone means it was
 *   cleared on another device).
 * - Unsaved cache: it has edits the server never saw. If the server has not moved since (same
 *   version, or no draft), the cache is pushed. The same if it moved to a value this tab sent: a save
 *   that was out when the page was left is dated later than the edit that followed it. If it moved to
 *   anything else, the newer `updatedAt` wins and a tie goes to the server. Identical content is not a
 *   conflict. Two clocks are compared, so a client clock that is minutes off can pick the wrong side;
 *   the cost is one stale draft.
 */
export function mergeDraft(cache: CacheEntry | null, server: ServerDraft | null): Merge {
  if (!cache) return server ? { take: 'server', draft: server, lostLocal: false } : { take: 'none' }
  if (cache.tombstone) {
    const newer = cache.keepNewer && server && server.version !== cache.version && !sameJson(server.payload, cache.value) && !among(cache.sent, server.payload)
    return newer ? { take: 'server', draft: server, lostLocal: false } : { take: 'delete' }
  }
  if (!cache.dirty) return server ? { take: 'server', draft: server, lostLocal: false } : { take: 'none' }
  if (!server || server.version === cache.version) return { take: 'cache' }
  if (sameJson(server.payload, cache.value)) return { take: 'server', draft: server, lostLocal: false }
  if (among(cache.sent, server.payload) || cache.editedAt > server.updatedAtMs) return { take: 'cache' }
  return { take: 'server', draft: server, lostLocal: true }
}

// ---- Debounce with a maximum wait ----

export type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  now: () => number
}

/**
 * Runs `fn` after `delayMs` of quiet, but never later than `maxWaitMs` after the first call of a
 * burst, so someone typing without a pause still gets saved.
 */
export function createDebouncer(fn: () => void, timers: Timers, delayMs = DRAFT_DEBOUNCE_MS, maxWaitMs = DRAFT_MAX_WAIT_MS) {
  let handle: unknown = null
  let burstStart = 0
  const run = () => {
    handle = null
    fn()
  }
  return {
    schedule() {
      const now = timers.now()
      if (handle !== null) timers.clearTimeout(handle)
      else burstStart = now
      handle = timers.setTimeout(run, Math.max(0, Math.min(delayMs, burstStart + maxWaitMs - now)))
    },
    cancel() {
      if (handle !== null) timers.clearTimeout(handle)
      handle = null
    },
    pending: () => handle !== null,
  }
}

// ---- The engine ----

/** `version` in a reply is the one the server is at, also when the draft was cleared; 0 when there never was one. */
export type GetResult = { kind: 'ok'; draft: ServerDraft | null; version: number } | { kind: 'offline' } | { kind: 'error' }
export type PutResult =
  | { kind: 'saved'; version: number; updatedAtMs: number }
  | { kind: 'conflict'; draft: ServerDraft | null; version: number }
  | { kind: 'refused'; opensAt: string }
  | { kind: 'offline'; retryAfterMs?: number }
  | { kind: 'rejected'; reason: SyncError }
/** 'kept': the draft on the server is not one the delete meant. */
export type DeleteResult = { kind: 'ok'; version: number } | { kind: 'kept' } | { kind: 'offline' }

export type Transport = {
  get: () => Promise<GetResult>
  /** Saves over the draft at `version`. `through`: the newest version our earlier saves can make; the server numbers this one after it. */
  put: (payload: unknown, which: { version: number; through: number }, options: { keepalive: boolean }) => Promise<PutResult>
  /**
   * Deletes the draft at `version`, or without one any draft up to `through`: what was written since, in another tab or on
   * another device, stays. A save of ours that is still on its way, up to `through`, is refused when it arrives.
   */
  delete: (which: { version?: number; through: number }, options: { keepalive: boolean }) => Promise<DeleteResult>
}
export type Cache = { read: () => CacheEntry | null; write: (entry: CacheEntry | null) => void }

export type SyncSnapshot = {
  /** The current value; null when there is no draft. */
  value: unknown
  status: SyncStatus
  /** Set when another tab's or device's newer draft replaced edits made here. Reset by the next edit. */
  conflict: 'server_won' | null
  /** Set when a new quiz draft was refused because the set was taken today. */
  refused: { opensAt: string } | null
  error: SyncError | null
}

export type EngineOptions = {
  transport: Transport
  cache: Cache
  timers: Timers
  onChange: (snapshot: SyncSnapshot) => void
  /** Turns a stored value (server or cache) into the surface's type, or null when it is not usable. */
  parse?: (raw: unknown) => unknown | null
  debounceMs?: number
  maxWaitMs?: number
}

const BACKOFF_MS = [2000, 4000, 8000, 16_000, 30_000]
const MAX_CONFLICT_ROUNDS = 3
/** How many unconfirmed saves are remembered. Each retry of a changed text adds one. */
const MAX_SENT = 3

export function createDraftEngine(options: EngineOptions) {
  const { transport, cache, timers } = options
  const parse = options.parse ?? ((raw: unknown) => raw)

  let value: unknown = null
  let version = 0
  let editedAt = 0
  let editSeq = 0
  let dirty = false
  let tombstone = false
  /** The delete that is waiting ends only this value and what was sent of it before the clear; null deletes whatever is there. */
  let ended: { value: unknown; sent: unknown[] } | null = null
  let sent: unknown[] = []
  let loaded = false
  let status: SyncStatus = 'loading'
  let conflict: SyncSnapshot['conflict'] = null
  let refused: SyncSnapshot['refused'] = null
  let error: SyncError | null = null
  let disposed = false
  let inflight: Promise<void> | null = null
  let failures = 0
  let retryHandle: unknown = null
  let loading: Promise<void> | undefined

  const emit = () => options.onChange({ value, status, conflict, refused, error })
  const held = (): CacheEntry | null => {
    const unconfirmed = sent.length > 0 ? { sent: (tombstone && ended?.sent) || sent } : {}
    if (tombstone) return { value: ended?.value ?? null, version, editedAt, dirty: false, tombstone: true, ...(ended ? { keepNewer: true } : {}), ...unconfirmed }
    return value === null ? null : { value, version, editedAt, dirty, ...unconfirmed }
  }
  const writeCache = () => cache.write(held())
  const cancelRetry = () => {
    if (retryHandle !== null) timers.clearTimeout(retryHandle)
    retryHandle = null
  }
  const debouncer = createDebouncer(() => void drain(false), timers, options.debounceMs, options.maxWaitMs)

  /** Whatever is waiting on the network: the first load, a delete, or the unsaved value. */
  const retryWork = () => (!loaded ? (loading = load()) : tombstone ? sendDelete() : drain(false))

  function goOffline(retryAfterMs?: number) {
    status = 'offline'
    emit()
    cancelRetry()
    if (disposed) return
    const wait = Math.max(retryAfterMs ?? 0, BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)])
    failures += 1
    retryHandle = timers.setTimeout(() => {
      retryHandle = null
      void retryWork()
    }, wait)
  }

  /** The newest version that saves of ours can make, the unconfirmed ones included. */
  const reach = () => version + sent.length

  /**
   * Deletes the draft on the server; false when it has to be tried again. Every request names a version: the student may be
   * writing again already, and a delete that arrives after that save must not take it.
   */
  async function deleteDraft(): Promise<boolean> {
    const only = ended
    const first = await transport.delete(only ? { version, through: reach() } : { through: reach() }, { keepalive: false })
    if (first.kind === 'ok') version = Math.max(version, first.version)
    if (first.kind !== 'kept') return first.kind === 'ok'
    if (!only && !tombstone) return true
    // The page was left: the next visit finishes it, from the tombstone.
    if (!only && disposed) return false
    // Another draft is there. The number held here can be an old one (the reply to a save was lost), so the draft is read. When
    // only this page's text is to go, anything else was written since and stays.
    const now = await transport.get()
    if (now.kind !== 'ok') return now.kind !== 'offline'
    if (!now.draft || (only ? !sameJson(now.draft.payload, only.value) && !among(only.sent, now.draft.payload) : !tombstone)) return true
    const second = await transport.delete({ version: now.draft.version, through: now.draft.version }, { keepalive: false })
    if (second.kind === 'ok') version = Math.max(version, second.version)
    return second.kind !== 'offline'
  }

  /** Until the delete is done the tombstone stays in the cache, so a page that is left or reloaded finishes it on the next visit. */
  async function sendDelete() {
    const seq = editSeq
    const done = await deleteDraft()
    // Cleared again or written again meanwhile: what is held now is not this delete's to settle.
    if (seq !== editSeq) return
    if (done && cache.read()?.tombstone) cache.write(null)
    if (disposed) return
    if (!done) return goOffline()
    tombstone = false
    sent = []
    failures = 0
    status = 'saved'
    emit()
  }

  /** Remembers what is about to be sent, before it goes. Returns the newest version that the saves before it can make. */
  function noteSent(): number {
    const before = sent.filter((one) => !sameJson(one, value)).slice(1 - MAX_SENT)
    sent = [...before, value]
    writeCache()
    return version + before.length
  }

  /** Saves the current value once, repeating when a conflict is settled in our favour. */
  function drain(keepalive: boolean): Promise<void> {
    if (inflight) return inflight
    if (!dirty || tombstone || disposed || !loaded) return Promise.resolve()
    inflight = (async () => {
      try {
        for (let round = 0; round < MAX_CONFLICT_ROUNDS && dirty && !tombstone; round++) {
          if (payloadBytes(value) > MAX_DRAFT_BYTES) {
            status = 'error'
            error = 'too_large'
            emit()
            return
          }
          const seq = editSeq
          const sending = value
          const through = noteSent()
          status = 'saving'
          emit()
          const result = await transport.put(sending, { version, through }, { keepalive })
          if (disposed) {
            // The last save of a page that was left: a late clear() must know the version it made.
            if (result.kind === 'saved') version = result.version
            return
          }
          // Cleared meanwhile: the delete that is waiting for this reply does the rest.
          if (tombstone) {
            if (result.kind === 'saved') version = result.version
            return
          }
          if (result.kind === 'saved') {
            version = result.version
            failures = 0
            cancelRetry()
            sent = sent.slice(sent.findIndex((one) => sameJson(one, sending)) + 1)
            // Edits made while this was in flight keep it dirty. Their timer may have fired meanwhile, so set one again.
            if (seq === editSeq) dirty = false
            writeCache()
            status = dirty ? 'saving' : 'saved'
            if (dirty) debouncer.schedule()
            emit()
            return
          }
          if (result.kind === 'conflict') {
            const other = result.draft
            if (other === null) {
              version = result.version // gone elsewhere (submitted, expired); we still hold edits, so write them again
              continue
            }
            if (sameJson(other.payload, value)) {
              version = other.version
              sent = []
              if (seq === editSeq) dirty = false
              writeCache()
              status = dirty ? 'saving' : 'saved'
              if (dirty) debouncer.schedule()
              emit()
              return
            }
            if (among(sent, other.payload) || editedAt > other.updatedAtMs) {
              version = other.version // our edit is the newer one: overwrite
              continue
            }
            const theirs = parse(other.payload)
            version = other.version
            if (theirs === null) continue
            value = theirs
            dirty = false
            sent = []
            conflict = 'server_won'
            writeCache()
            status = 'saved'
            emit()
            return
          }
          if (result.kind === 'refused') {
            refused = { opensAt: result.opensAt }
            status = 'error'
            error = 'rejected'
            emit()
            return
          }
          if (result.kind === 'rejected') {
            status = 'error'
            error = result.reason
            emit()
            return
          }
          goOffline(result.retryAfterMs)
          return
        }
        if (dirty && !disposed) goOffline() // kept losing conflict rounds: try again later rather than loop
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /** Reads the server's draft and settles it against what is held here. */
  async function load() {
    const result = await transport.get()
    if (disposed) return
    if (result.kind === 'offline') return goOffline()
    if (result.kind === 'error') {
      // The server answered with something unusable. Work from the cache; edits will try to save.
      loaded = true
      if (tombstone) return sendDelete()
      status = 'error'
      error = 'rejected'
      emit()
      return
    }
    // Edits made while the load was in flight are newer than anything the cache held.
    const merged = mergeDraft(held(), result.draft)
    loaded = true
    failures = 0
    version = result.version
    if (merged.take === 'delete') {
      status = 'saving'
      emit()
      return sendDelete()
    }
    tombstone = false
    if (merged.take === 'server') {
      const theirs = parse(merged.draft.payload)
      if (theirs !== null) {
        value = theirs
        dirty = false
        sent = []
        conflict = merged.lostLocal ? 'server_won' : null
        writeCache()
      }
      status = dirty ? 'saving' : 'saved'
      emit()
      return dirty ? drain(false) : undefined
    }
    if (merged.take === 'cache') {
      emit()
      return drain(false)
    }
    if (!dirty) {
      value = null
      cache.write(null)
    }
    status = 'saved'
    emit()
  }

  return {
    /** Reads the cache, shows it at once, then settles it against the server. */
    async start() {
      const cached = cache.read()
      if (cached) {
        version = cached.version
        editedAt = cached.editedAt
        sent = cached.sent ?? []
        if (cached.tombstone) {
          tombstone = true
          ended = cached.keepNewer ? { value: cached.value, sent } : null
        } else {
          const parsed = parse(cached.value)
          if (parsed !== null) {
            value = parsed
            dirty = cached.dirty
          }
        }
      }
      emit()
      await (loading = load())
    },

    /** The student changed the value. It is saved after a quiet moment. */
    set(next: unknown) {
      if (disposed) return
      value = next
      tombstone = false
      dirty = true
      editedAt = timers.now()
      editSeq++
      conflict = null
      refused = null
      error = null
      writeCache()
      // Before the first load the waiting retry is that load, and nothing is saved until it has worked: it stays.
      if (loaded) {
        cancelRetry()
        failures = 0
        status = 'saving'
      }
      emit()
      if (loaded) debouncer.schedule()
    },

    /**
     * The answer was submitted or discarded: there is no draft any more. Resolves when the server
     * agrees, or when it cannot be reached (the delete is then retried and the cache remembers it).
     * With `keepNewer`, text written since in another tab or on another device stays. It always does once the page was left:
     * only the text this engine held is done with, and the student may have written more since.
     */
    async clear(options: { keepNewer?: boolean } = {}) {
      const seq = editSeq
      const held = value
      debouncer.cancel()
      // As in set(): before the first load the waiting retry is that load.
      if (loaded) cancelRetry()
      // What the server held is not known before the first load, and newer text could not be told from it.
      if (options.keepNewer && !disposed && !loaded) await loading
      if (disposed && inflight) await inflight
      const keepNewer = disposed || options.keepNewer
      if (keepNewer && (editSeq !== seq || (held !== null && !sameJson(value, held)))) return
      if (disposed) {
        const cached = cache.read()
        if (cached && cached.editedAt > editedAt) return
      } else editedAt = timers.now()
      // Cleared twice: what the first one ended is still what is to go.
      if (!keepNewer) ended = null
      else if (!tombstone) ended = { value, sent }
      value = null
      dirty = false
      tombstone = true
      const cleared = ++editSeq
      conflict = null
      refused = null
      error = null
      writeCache()
      if (!disposed) {
        status = 'saving'
        emit()
      }
      // The draft is gone here at once. Waiting comes after that, so what is typed meanwhile is a new draft and stays.
      if (!loaded && !disposed) return loading
      if (inflight) await inflight
      if (editSeq === cleared) await sendDelete()
    },

    /** Saves now (before navigating or submitting) and waits for the answer. */
    async flush() {
      debouncer.cancel()
      for (let i = 0; i < MAX_CONFLICT_ROUNDS && dirty && status !== 'offline' && status !== 'error'; i++) await drain(false)
    },

    /** The page is going away: sends what is unsaved, or a delete that is not confirmed, with `keepalive`, without waiting. */
    flushKeepalive() {
      debouncer.cancel()
      // Cleared, and the server has not confirmed it: the delete may still be waiting for a save, or its request may end with the page.
      if (tombstone) return void transport.delete(ended ? { version: inflight ? reach() : version, through: reach() } : { through: reach() }, { keepalive: true })
      if (!inflight) return void drain(true)
      // A save is still out and holds older text. This one follows it, with the version that save will make.
      if (disposed || !dirty || among(sent.slice(-1), value) || payloadBytes(value) > MAX_DRAFT_BYTES) return
      const next = reach()
      void transport.put(value, { version: next, through: noteSent() }, { keepalive: true })
    },

    /** The network is back, or the tab is visible again: tries waiting work now. */
    retryNow() {
      if (disposed || (status !== 'offline' && status !== 'error')) return
      cancelRetry()
      failures = 0
      void retryWork()
    },

    dispose() {
      disposed = true
      debouncer.cancel()
      cancelRetry()
    },
  }
}

export type DraftEngine = ReturnType<typeof createDraftEngine>
