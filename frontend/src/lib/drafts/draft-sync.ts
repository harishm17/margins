/**
 * The logic behind useServerDraft (spec §18.7), with no React, fetch or storage in it so it can be
 * tested with a fake clock: the merge rule for cache against server, and the engine that debounces,
 * saves one request at a time, settles conflicts and survives being offline.
 *
 * The sessionStorage cache is only a cache: it holds the latest value even when the server cannot be
 * reached, and it is read once at start to be compared with the server by `mergeDraft`. Once the
 * server has answered it is a copy, never the source of truth.
 */

import { DRAFT_DEBOUNCE_MS, DRAFT_MAX_WAIT_MS, MAX_DRAFT_BYTES, payloadBytes } from './draft-contract'

export type SyncStatus = 'loading' | 'saved' | 'saving' | 'offline' | 'error'
/** Why status is 'error': the size check or the server refused this content for good. Changing it may fix it. */
export type SyncError = 'too_large' | 'rejected'

/** What the cache holds for one draft. */
export type CacheEntry = {
  value: unknown
  /** The server version this value was last known to be based on; 0 when none. */
  version: number
  /** When the student last changed it (client clock, ms). */
  editedAt: number
  /** Changed since the last save the server confirmed. */
  dirty: boolean
  /** The student cleared it (submitted) and the server has not confirmed the delete yet. */
  tombstone?: boolean
  /** With a tombstone: only the draft at `version`, or one that holds exactly `value`, is to be deleted. Any other is newer and stays. */
  keepNewer?: boolean
}

export type ServerDraft = { payload: unknown; version: number; updatedAtMs: number }

export type Merge =
  | { take: 'none' }
  | { take: 'server'; draft: ServerDraft; lostLocal: boolean }
  | { take: 'cache'; baseVersion: number }
  | { take: 'delete' }

/** The database returns an object's keys in its own order, so the order says nothing. */
const inKeyOrder = (_key: string, value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a, inKeyOrder) === JSON.stringify(b, inKeyOrder)

/**
 * Which side of a cache entry and the server's draft wins at start.
 * - No cache: the server's draft, if any.
 * - Tombstone: the student cleared it; delete it on the server too, unless it is limited to what was cleared (`keepNewer`) and
 *   the server holds something else.
 * - Saved cache: the server is the truth (a saved cache with the server's draft gone means it was
 *   cleared on another device).
 * - Unsaved cache: it has edits the server never saw. If the server has not moved since (same
 *   version, or no draft), the cache is pushed. If it has moved, the newer `updatedAt` wins and a tie
 *   goes to the server. Identical content is not a conflict. Two clocks are compared, so a client
 *   clock that is minutes off can pick the wrong side; the cost is one stale draft.
 */
export function mergeDraft(cache: CacheEntry | null, server: ServerDraft | null): Merge {
  if (!cache) return server ? { take: 'server', draft: server, lostLocal: false } : { take: 'none' }
  if (cache.tombstone) {
    const newer = cache.keepNewer && server && server.version !== cache.version && !sameJson(server.payload, cache.value)
    return newer ? { take: 'server', draft: server, lostLocal: false } : { take: 'delete' }
  }
  if (!cache.dirty) return server ? { take: 'server', draft: server, lostLocal: false } : { take: 'none' }
  if (!server) return { take: 'cache', baseVersion: 0 }
  if (server.version === cache.version) return { take: 'cache', baseVersion: server.version }
  if (sameJson(server.payload, cache.value)) return { take: 'server', draft: server, lostLocal: false }
  if (cache.editedAt > server.updatedAtMs) return { take: 'cache', baseVersion: server.version }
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

export type GetResult = { kind: 'ok'; draft: ServerDraft | null } | { kind: 'offline' } | { kind: 'error' }
export type PutResult =
  | { kind: 'saved'; version: number; updatedAtMs: number }
  | { kind: 'conflict'; draft: ServerDraft | null }
  | { kind: 'refused'; opensAt: string }
  | { kind: 'offline'; retryAfterMs?: number }
  | { kind: 'rejected'; reason: SyncError }
/** 'kept': a delete limited to a version found no draft at that version. */
export type DeleteResult = { kind: 'ok' } | { kind: 'kept' } | { kind: 'offline' }

export type Transport = {
  get: () => Promise<GetResult>
  put: (payload: unknown, version: number, options: { keepalive: boolean }) => Promise<PutResult>
  /** With a version, only a draft still at that version is deleted: one written since, in another tab or on another device, stays. */
  delete: (version?: number) => Promise<DeleteResult>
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

export function createDraftEngine(options: EngineOptions) {
  const { transport, cache, timers } = options
  const parse = options.parse ?? ((raw: unknown) => raw)

  let value: unknown = null
  let version = 0
  let editedAt = 0
  let editSeq = 0
  let dirty = false
  let tombstone = false
  /** The delete that is waiting ends only this value, at `version`; null deletes whatever is there. */
  let ended: { value: unknown } | null = null
  let loaded = false
  let status: SyncStatus = 'loading'
  let conflict: SyncSnapshot['conflict'] = null
  let refused: SyncSnapshot['refused'] = null
  let error: SyncError | null = null
  let disposed = false
  let inflight: Promise<void> | null = null
  let deleting: Promise<boolean> | null = null
  let failures = 0
  let retryHandle: unknown = null
  let loading: Promise<void> | undefined

  const emit = () => options.onChange({ value, status, conflict, refused, error })
  const held = (): CacheEntry | null => {
    if (tombstone) return { value: ended?.value ?? null, version, editedAt, dirty: false, tombstone: true, ...(ended ? { keepNewer: true } : {}) }
    return value === null ? null : { value, version, editedAt, dirty }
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

  /** Deletes the draft on the server; false when it has to be tried again. */
  async function deleteDraft(): Promise<boolean> {
    if (!ended) return (await transport.delete()).kind !== 'offline'
    const { value: sent } = ended
    const first = await transport.delete(version)
    if (first.kind !== 'kept') return first.kind === 'ok'
    // Nothing at that version. The number held here can be an old one (the reply to a save was lost), so the draft is read: the
    // same content is the one to delete, anything else was written since.
    const now = await transport.get()
    if (now.kind !== 'ok') return now.kind !== 'offline'
    if (!now.draft || !sameJson(now.draft.payload, sent)) return true
    return (await transport.delete(now.draft.version)).kind !== 'offline'
  }

  /** Until the delete is done the tombstone stays in the cache, so a page that is left or reloaded finishes it on the next visit. */
  async function sendDelete() {
    const mine = (deleting = deleteDraft())
    const done = await mine
    if (deleting === mine) deleting = null
    if (done && cache.read()?.tombstone) cache.write(null)
    // Left meanwhile, or the student is writing again.
    if (disposed || !tombstone) return
    if (!done) return goOffline()
    tombstone = false
    failures = 0
    status = 'saved'
    emit()
  }

  /** Saves the current value once, repeating when a conflict is settled in our favour. */
  function drain(keepalive: boolean): Promise<void> {
    if (inflight) return inflight
    if (!dirty || tombstone || disposed || !loaded) return Promise.resolve()
    inflight = (async () => {
      try {
        // A delete still on its way could reach the server after this save and take it too. A page that is going away cannot wait.
        if (deleting && !keepalive) await deleting
        for (let round = 0; round < MAX_CONFLICT_ROUNDS && dirty && !tombstone; round++) {
          if (payloadBytes(value) > MAX_DRAFT_BYTES) {
            status = 'error'
            error = 'too_large'
            emit()
            return
          }
          const seq = editSeq
          status = 'saving'
          emit()
          const result = await transport.put(value, version, { keepalive })
          if (disposed) {
            // The last save of a page that was left: a late clear() must know the version it made.
            if (result.kind === 'saved') version = result.version
            return
          }
          if (result.kind === 'saved') {
            version = result.version
            failures = 0
            cancelRetry()
            if (tombstone) return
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
              version = 0 // gone elsewhere (submitted, expired); we still hold edits, so write them again
              continue
            }
            if (sameJson(other.payload, value)) {
              version = other.version
              if (seq === editSeq) dirty = false
              writeCache()
              status = dirty ? 'saving' : 'saved'
              if (dirty) debouncer.schedule()
              emit()
              return
            }
            if (editedAt > other.updatedAtMs) {
              version = other.version // our edit is the newer one: overwrite
              continue
            }
            const theirs = parse(other.payload)
            version = other.version
            if (theirs === null) continue
            value = theirs
            dirty = false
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
      status = 'error'
      error = 'rejected'
      emit()
      return
    }
    // Edits made while the load was in flight are newer than anything the cache held.
    const merged = mergeDraft(held(), result.draft)
    loaded = true
    failures = 0
    if (merged.take === 'delete') {
      if (ended && result.draft) version = result.draft.version
      status = 'saving'
      emit()
      return sendDelete()
    }
    tombstone = false
    if (merged.take === 'server') {
      const theirs = parse(merged.draft.payload)
      version = merged.draft.version
      if (theirs !== null) {
        value = theirs
        dirty = false
        conflict = merged.lostLocal ? 'server_won' : null
        writeCache()
      }
      status = dirty ? 'saving' : 'saved'
      emit()
      return dirty ? drain(false) : undefined
    }
    if (merged.take === 'cache') {
      version = merged.baseVersion
      emit()
      return drain(false)
    }
    if (!dirty) {
      value = null
      version = 0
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
        if (cached.tombstone) {
          tombstone = true
          ended = cached.keepNewer ? { value: cached.value } : null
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
      const sent = value
      debouncer.cancel()
      // As in set(): before the first load the waiting retry is that load.
      if (loaded) cancelRetry()
      // What the server held is not known before the first load, and newer text could not be told from it.
      if (options.keepNewer && !disposed) await loading
      if (inflight) await inflight.catch(() => undefined)
      // Written while that save was awaited: it is the draft now, and its own save replaces what was cleared.
      if (editSeq !== seq && !tombstone) return
      const keepNewer = disposed || options.keepNewer
      if (keepNewer && (editSeq !== seq || (sent !== null && !sameJson(value, sent)))) return
      if (disposed) {
        const cached = cache.read()
        if (cached && cached.editedAt > editedAt) return
      } else editedAt = timers.now()
      ended = keepNewer ? { value } : null
      value = null
      dirty = false
      tombstone = true
      editSeq++
      conflict = null
      refused = null
      error = null
      writeCache()
      if (!disposed) {
        status = 'saving'
        emit()
      }
      await sendDelete()
    },

    /** Saves now (before navigating or submitting) and waits for the answer. */
    async flush() {
      debouncer.cancel()
      for (let i = 0; i < MAX_CONFLICT_ROUNDS && dirty && status !== 'offline' && status !== 'error'; i++) await drain(false)
    },

    /** The page is going away: sends what is unsaved with `keepalive`, without waiting. */
    flushKeepalive() {
      debouncer.cancel()
      void drain(true)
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
