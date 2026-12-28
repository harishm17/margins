'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { toast } from '@/components/ui/toaster'
import { randomUUID } from '@/lib/random-uuid'
import {
  groupProgress,
  uploadOf,
  replaceProblem,
  losesWork,
  mergeServerProgress,
  heldWithOldMarks,
  parseProgress,
  type HeldRow,
  type PracticeProgress,
  type ProblemProgress,
  type ProblemRef,
  isPositionId,
  problemName,
} from './practice-keys'

/**
 * Practice progress is kept on the server (POST /api/topics/[id]/practice-progress, one row per
 * problem) so it follows the student across devices, and cached in localStorage so the views read
 * it synchronously and it works offline. Each change is written to the cache at once and sent to
 * the server a moment later. When a topic page opens, <PracticeProgressSync> loads the server's
 * rows into the cache, and uploads whatever the browser has that the server does not (the first
 * time, that is everything the browser stored before the server did).
 *
 * A step is named by its problem's id and its own position, so adding problems keeps earlier
 * progress, while new problems in place of the old ones start clean.
 */

const EVENT = 'margins:practice-progress'
const SAVED_EVENT = 'margins:practice-saved'
const REJECTED_EVENT = 'margins:practice-rejected'
const storageKey = (topicId: string) => `margins:practice:${topicId}`
const syncedKey = (topicId: string) => `margins:practice-synced:${topicId}`
/** The titles of the problems that go by their position, as last loaded (`mergeServerProgress`). */
const seenKey = (topicId: string) => `margins:practice-seen:${topicId}`

function readSeen(topicId: string): ProblemRef[] {
  try {
    const seen: unknown = JSON.parse(window.localStorage.getItem(seenKey(topicId)) ?? '[]')
    return Array.isArray(seen) ? seen : []
  } catch {
    return []
  }
}

/** What this browser knows of the server's rows, by problem id (`HeldRow`, `mergeServerProgress`). */
const heldKey = (topicId: string) => `margins:practice-held:${topicId}`

function readHeld(topicId: string): Record<string, HeldRow> {
  try {
    const held: unknown = JSON.parse(window.localStorage.getItem(heldKey(topicId)) ?? '{}')
    return held && typeof held === 'object' ? (held as Record<string, HeldRow>) : {}
  } catch {
    return {}
  }
}

function writeHeld(topicId: string, held: Record<string, HeldRow>) {
  try {
    window.localStorage.setItem(heldKey(topicId), JSON.stringify(held))
  } catch {
    // Without storage there is no local progress to keep either.
  }
}

/** The problems with an unanswered change, as kept before rows had versions. Read once more on load, then removed. */
const oldMarksKey = (topicId: string) => `margins:practice-unsaved:${topicId}`

function readOldMarks(topicId: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(oldMarksKey(topicId)) ?? '[]')
  } catch {
    return []
  }
}

const heldRow = (topicId: string, problemId: string): HeldRow => readHeld(topicId)[problemId] ?? { version: 0, run: '', unsaved: false }

/** The version never goes down here: of two answers, the one that arrives last can be the older. */
function hold(topicId: string, problemId: string, change: Partial<HeldRow>) {
  const held = heldRow(topicId, problemId)
  writeHeld(topicId, { ...readHeld(topicId), [problemId]: { ...held, ...change, version: Math.max(held.version, change.version ?? 0) } })
}

const REPLACED_NOTICE = 'practice-replaced'

/**
 * The practice on this page is no longer the topic's (it was written again), so what the student does here cannot be kept.
 * Every request about it that is refused for that reason says so here: saves, checks, hints, "I don't know" and the tutor.
 */
export function practiceReplaced() {
  toast('This practice changed', {
    id: REPLACED_NOTICE,
    description: 'What you do here is no longer saved. Reload the page to continue.',
    duration: Infinity,
    action: { label: 'Reload', onClick: () => window.location.reload() },
  })
}

function subscribe(callback: () => void) {
  window.addEventListener(EVENT, callback)
  window.addEventListener('storage', callback)
  return () => {
    window.removeEventListener(EVENT, callback)
    window.removeEventListener('storage', callback)
  }
}

function read(topicId: string): string {
  try {
    return window.localStorage.getItem(storageKey(topicId)) ?? ''
  } catch {
    return ''
  }
}

/** Whether the progress is stored: storage can be full or blocked. */
function write(topicId: string, progress: PracticeProgress): boolean {
  try {
    window.localStorage.setItem(storageKey(topicId), JSON.stringify(progress))
  } catch {
    return false
  }
  window.dispatchEvent(new Event(EVENT))
  return true
}

/**
 * The topics where a change of the student's was not kept, until they dismiss the notice or open the topic again. It is kept
 * here because a change dropped on load is known before the practice view is there to say so.
 */
const notKept = new Set<string>()

function setNotKept(topicId: string, value: boolean) {
  if (value) notKept.add(topicId)
  else notKept.delete(topicId)
  window.dispatchEvent(new Event(EVENT))
}

// ---------------------------------------------------------------------------------------
// Sending to the server

/** The row and the run a request is made on. */
const madeOn = (topicId: string, problemId: string) => {
  const { version, run } = heldRow(topicId, problemId)
  return { version, run }
}

/**
 * The same for a tutor request, which goes out beside the saves. While one is on its way the page cannot say what the row is
 * (a "Start over" may be waiting behind it), so it says nothing and the save alone decides.
 */
export const tutorMadeOn = (topicId: string, problemId: string) => (inFlight.has(`${topicId}:${problemId}`) ? {} : madeOn(topicId, problemId))

type Payload = ProblemProgress & { problemTitle?: string; migrated?: boolean }

/** Whether the server has answered for this state: stored it or refused it. */
async function send(topicId: string, payload: Payload): Promise<boolean> {
  try {
    const response = await fetch(`/api/topics/${topicId}/practice-progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, ...madeOn(topicId, payload.problemId) }),
      keepalive: true,
    })
    const body = (await response.json().catch(() => null)) as { code?: unknown; version?: number; problem?: ProblemProgress | null } | null
    if (response.status === 409 && body?.code === 'STALE_PRACTICE') {
      practiceReplaced()
      return true
    }
    // Refused: the state cannot follow what is stored (400), it holds help a step without an attempt has not earned (ATTEMPT_FIRST,
    // spec 18.4), or the row has moved since (PRACTICE_MOVED, which brings it along).
    if (response.status === 400 || response.status === 409) {
      await practiceMoved(topicId, payload.problemId, body?.problem)
      return true
    }
    if (!response.ok) return false
    if (body?.version !== undefined) hold(topicId, payload.problemId, { version: body.version })
    // Every stored save can move the topic: each checked step writes evidence and a finished problem changes the next step.
    // The page reads them again only now, once the server has them; a refresh sent when the step was checked ran before
    // this request and showed the figure from one step back (production walk 2026-12-03, W12).
    window.dispatchEvent(new Event(SAVED_EVENT))
    return true
  } catch {
    // Offline or the server is down: the browser keeps the progress and uploads it on the next visit.
    return false
  }
}

/** A request about this problem was refused for what is stored: the browser goes back to that. `row` is what the refusal brought along. */
export async function practiceMoved(topicId: string, problemId: string, row: ProblemProgress | null | undefined) {
  if (row !== undefined) takeServerRow(topicId, problemId, row)
  else await restoreFromServer(topicId, problemId)
}

/** The browser takes the server's state of a problem. The view says so when that costs the student something (`losesWork`). */
function takeServerRow(topicId: string, problemId: string, row: ProblemProgress | null) {
  const before = parseProgress(read(topicId))
  const after = replaceProblem(before, problemId, row)
  const lost = losesWork(before, problemId, row, heldRow(topicId, problemId))
  // A change still waiting to be sent was made on what is taken back here.
  const id = `${topicId}:${problemId}`
  clearTimeout(timers.get(id)?.timer)
  timers.delete(id)
  writeHeld(topicId, { ...readHeld(topicId), [problemId]: { version: row?.version ?? 0, run: row?.run ?? '', unsaved: false } })
  if (changedProblems(before, after).length === 0) return
  write(topicId, after)
  if (lost) setNotKept(topicId, true)
  window.dispatchEvent(new Event(REJECTED_EVENT))
}

/** The same, for a refusal that does not bring the row along. */
async function restoreFromServer(topicId: string, problemId: string) {
  try {
    const response = await fetch(`/api/topics/${topicId}/practice-progress`)
    if (response.ok) {
      const { problems } = (await response.json()) as { problems: ProblemProgress[] }
      return takeServerRow(topicId, problemId, problems.find((item) => item.problemId === problemId) ?? null)
    }
  } catch {
    // Offline: the notice still shows, and the next visit loads the server's rows.
  }
  setNotKept(topicId, true)
  window.dispatchEvent(new Event(REJECTED_EVENT))
}

const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>()
/** The last request of each problem: the next one starts when it has ended, so the server sees a problem's saves in the order they were made. */
const inFlight = new Map<string, Promise<unknown>>()

function enqueue(id: string, task: () => Promise<unknown>) {
  const next = (inFlight.get(id) ?? Promise.resolve()).then(task, task)
  inFlight.set(id, next)
  void next.finally(() => {
    if (inFlight.get(id) === next) inFlight.delete(id)
  })
  return next
}

/**
 * Sends the problems whose progress changed, a moment after the last change. The latest state is read when it is sent; the
 * problem is named as the page showed it when it changed, so the server refuses the save once another has taken its place.
 */
function scheduleSync(topicId: string, changed: ProblemRef[]) {
  for (const problem of changed) {
    const problemId = problem.id
    const id = `${topicId}:${problemId}`
    hold(topicId, problemId, { unsaved: true })
    const pending = timers.get(id)
    if (pending) clearTimeout(pending.timer)
    const run = () => {
      timers.delete(id)
      const task = async () => {
        const group = groupProgress(parseProgress(read(topicId))).find((item) => item.problemId === problemId)
        // Nothing left locally means the problem was started over.
        const answered = await send(topicId, group ? { ...uploadOf(group), ...problemName(problem) } : { ...problemName(problem), solvedSteps: [], revealedSteps: [], hintedSteps: [], attemptedSteps: [], firstTrySteps: [], maxRungs: {} })
        // A change made while this one was on its way has a timer or a request of its own.
        if (answered && !timers.has(id) && inFlight.get(id) === mine) hold(topicId, problemId, { unsaved: false, startedOver: false })
      }
      const mine = enqueue(id, task)
    }
    timers.set(id, { timer: setTimeout(run, 250), run })
  }
}

/** Sends every change still waiting out its moment, now. The page is being hidden or closed, so a timer would never fire (the requests are keepalive). */
function flushPending() {
  for (const { timer, run } of [...timers.values()]) {
    clearTimeout(timer)
    run()
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPending)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPending()
  })
}

/** The problems whose steps differ between two states, including problems that became empty. */
function changedProblems(before: PracticeProgress, after: PracticeProgress) {
  const a = groupProgress(before).map(uploadOf)
  const b = groupProgress(after).map(uploadOf)
  const same = (x: ProblemProgress, y: ProblemProgress) => JSON.stringify(x) === JSON.stringify(y)
  const changed: string[] = []
  for (const group of b) if (!a.some((other) => same(other, group))) changed.push(group.problemId)
  for (const group of a) if (!b.some((other) => other.problemId === group.problemId)) changed.push(group.problemId)
  return changed
}

// ---------------------------------------------------------------------------------------
// The hook the views use

const NO_PROBLEMS: readonly ProblemRef[] = []

/** The raw stored string is the snapshot (a primitive, so React can compare it). `problems` is what the page shows; a view that only reads needs none. */
export function usePracticeProgress(topicId: string, problems: readonly ProblemRef[] = NO_PROBLEMS) {
  const raw = React.useSyncExternalStore(
    subscribe,
    () => read(topicId),
    () => ''
  )
  const progress = React.useMemo(() => parseProgress(raw), [raw])
  /** True after a change of the student's was not kept and the browser went back to the server's state. */
  const rejected = React.useSyncExternalStore(
    subscribe,
    () => notKept.has(topicId),
    () => false
  )
  /** How many saves were refused: a view can tell that what it showed before is stale. */
  const [rejections, setRejections] = React.useState(0)
  React.useEffect(() => {
    const onRejected = () => setRejections((count) => count + 1)
    window.addEventListener(REJECTED_EVENT, onRejected)
    return () => window.removeEventListener(REJECTED_EVENT, onRejected)
  }, [])

  const update = React.useCallback(
    (change: (current: PracticeProgress) => PracticeProgress) => {
      // Another tab has loaded a practice whose problems took these positions: what is stored is about those, so this page
      // changes nothing.
      const seen = readSeen(topicId)
      if (problems.some(({ id, title }) => isPositionId(id) && seen.some((other) => other.id === id && other.title !== title))) {
        practiceReplaced()
        return
      }
      const before = parseProgress(read(topicId))
      const next = change(before)
      // Not stored: there is no change to send, and what storage holds (nothing, when it is blocked) would be sent as a "Start over".
      if (!write(topicId, next)) {
        toast('Your progress is not being saved', {
          id: 'practice-not-stored',
          description: 'This browser cannot store data for this site: its storage is full or turned off.',
        })
        return
      }
      const changed = changedProblems(before, next)
      // Nothing left of a problem: it was started over, and a new run begins.
      const left = groupProgress(next)
      for (const id of changed) if (!left.some((group) => group.problemId === id)) hold(topicId, id, { run: randomUUID(), startedOver: true })
      scheduleSync(topicId, problems.filter(({ id }) => changed.includes(id)))
    },
    [topicId, problems]
  )

  /**
   * A checked answer. The step counts as attempted; a right one solves it, and it is a first-try success
   * when it is the step's first check.
   */
  const recordCheck = React.useCallback(
    (key: string, correct: boolean) =>
      update((current) => {
        const firstCheck = !current.attempted.includes(key)
        return {
          ...current,
          // The rung the student had reached at their first wrong check: a hint after it is not a clean success.
          missRungs: !correct && current.missRungs[key] === undefined ? { ...current.missRungs, [key]: current.rungs[key] ?? 0 } : current.missRungs,
          attempted: firstCheck ? [...current.attempted, key] : current.attempted,
          solved: correct && !current.solved.includes(key) ? [...current.solved, key] : current.solved,
          revealed: correct ? current.revealed.filter((item) => item !== key) : current.revealed,
          firstTry: correct && firstCheck ? [...current.firstTry, key] : current.firstTry,
        }
      }),
    [update]
  )
  const markRevealed = React.useCallback(
    (key: string) =>
      update((current) => ({
        ...current,
        revealed: current.revealed.includes(key) || current.solved.includes(key) ? current.revealed : [...current.revealed, key],
      })),
    [update]
  )
  /**
   * "I don't know" on a step: its first check, wrong. The step counts as attempted and as a miss at the rung it had reached;
   * nothing solves it. The server's tutor state has its own record of the button (practice-tutor, event `dont_know`).
   */
  const markDontKnow = React.useCallback(
    (key: string) =>
      update((current) => ({
        ...current,
        missRungs: current.missRungs[key] === undefined ? { ...current.missRungs, [key]: current.rungs[key] ?? 0 } : current.missRungs,
        attempted: current.attempted.includes(key) ? current.attempted : [...current.attempted, key],
        idk: current.idk.includes(key) ? current.idk : [...current.idk, key],
      })),
    [update]
  )
  /** A hint of a step was opened, at this rung: the step no longer counts towards the score when the problem is finished. */
  const markHinted = React.useCallback(
    (key: string, rung: number) =>
      update((current) => ({
        ...current,
        hinted: current.hinted.includes(key) ? current.hinted : [...current.hinted, key],
        rungs: { ...current.rungs, [key]: Math.max(current.rungs[key] ?? 0, rung) },
      })),
    [update]
  )
  /** The one-line answer to "What tripped you up?" for a problem, by its id. */
  const setTrippedUp = React.useCallback(
    (problem: string, answer: string) => update((current) => ({ ...current, trippedUp: { ...current.trippedUp, [problem]: answer } })),
    [update]
  )
  /** Forget the given steps and the problem's "tripped up" answer, to work a problem again. */
  const clear = React.useCallback(
    (keys: string[], problem: string) =>
      update((current) => ({
        solved: current.solved.filter((item) => !keys.includes(item)),
        revealed: current.revealed.filter((item) => !keys.includes(item)),
        hinted: current.hinted.filter((item) => !keys.includes(item)),
        attempted: current.attempted.filter((item) => !keys.includes(item)),
        firstTry: current.firstTry.filter((item) => !keys.includes(item)),
        rungs: Object.fromEntries(Object.entries(current.rungs).filter(([item]) => !keys.includes(item))),
        missRungs: Object.fromEntries(Object.entries(current.missRungs).filter(([item]) => !keys.includes(item))),
        idk: current.idk.filter((item) => !keys.includes(item)),
        trippedUp: Object.fromEntries(Object.entries(current.trippedUp).filter(([item]) => item !== problem)),
      })),
    [update]
  )

  return { progress, rejected, rejections, dismissRejected: () => setNotKept(topicId, false), recordCheck, markDontKnow, markRevealed, markHinted, setTrippedUp, clear }
}

// ---------------------------------------------------------------------------------------
// Loading from the server, once per topic page

/**
 * Loads the server's practice progress into the browser's cache when a topic page opens (so a
 * reload or another device shows it), uploads what only the browser has (the first time: the
 * progress kept before the server stored any, without scoring it), and refreshes the page after
 * each save the server stored, since each can move the topic's progress and next step. Renders nothing.
 */
export function PracticeProgressSync({ topicId, server, problems }: { topicId: string; server: ProblemProgress[]; problems: ProblemRef[] }) {
  const router = useRouter()
  const done = React.useRef<string | null>(null)

  React.useEffect(() => {
    // With no practice on the page there is nothing to compare with: what the browser holds waits.
    const positions = JSON.stringify(problems.filter(({ id }) => isPositionId(id)).map(({ id, title }) => ({ id, title })))
    // Problems that go by their position and were replaced while the page is open are loaded again.
    const loaded = `${topicId}:${positions}`
    if (done.current === loaded || problems.length === 0) return
    const opened = !done.current?.startsWith(`${topicId}:`)
    done.current = loaded
    const local = parseProgress(read(topicId))
    const { merged, toUpload, toResend, lost, held } = mergeServerProgress(local, server, problems, readSeen(topicId), heldWithOldMarks(readHeld(topicId), readOldMarks(topicId), server))
    if (JSON.stringify(merged) !== JSON.stringify(local)) write(topicId, merged)
    writeHeld(topicId, held)
    // Opening the topic clears an old notice. Loading replaced problems later does not: a save may have been refused just before.
    if (opened || lost.length > 0) setNotKept(topicId, lost.length > 0)

    let alreadySynced = false
    try {
      alreadySynced = window.localStorage.getItem(syncedKey(topicId)) === '1'
    } catch {
      // Without storage the upload simply repeats; the server joins it with what it has.
    }
    for (const progress of toUpload) {
      const problem = problems.find(({ id }) => id === progress.problemId)
      if (problem) void send(topicId, { ...progress, ...problemName(problem), migrated: !alreadySynced })
    }
    // A step left with a miss on an earlier day is settled as a failed first try when the progress is read (spec 18.4).
    if (server.some((problem) => (problem.attemptedSteps ?? []).some((step) => !problem.solvedSteps.includes(step) && !problem.revealedSteps.includes(step)))) {
      void fetch(`/api/topics/${topicId}/practice-progress`).catch(() => undefined)
    }
    try {
      window.localStorage.setItem(syncedKey(topicId), '1')
      window.localStorage.setItem(seenKey(topicId), positions)
      window.localStorage.removeItem(oldMarksKey(topicId))
    } catch {
      // See above.
    }
    scheduleSync(topicId, problems.filter(({ id }) => toResend.includes(id)))
  }, [topicId, server, problems])

  // The notice is about the problems that were on the page: it goes when others are loaded or the topic is left.
  const shown = problems.map(({ id, title }) => `${id}|${title}`).join('\n')
  React.useEffect(() => () => void toast.dismiss(REPLACED_NOTICE), [topicId, shown])

  React.useEffect(() => {
    const onSaved = () => React.startTransition(() => router.refresh())
    window.addEventListener(SAVED_EVENT, onSaved)
    return () => window.removeEventListener(SAVED_EVENT, onSaved)
  }, [router])

  return null
}
