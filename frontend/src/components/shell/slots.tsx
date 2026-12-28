'use client'

import * as React from 'react'
import { createPortal } from 'react-dom'

export type Crumb = { label: string; href?: string }

type SlotName = 'actions' | 'status' | 'title'

type SlotsState = {
  targets: Record<SlotName, HTMLElement | null>
  /** Breadcrumbs a page set itself, replacing the ones worked out from the URL. */
  crumbs: Crumb[] | null
}

const EMPTY: SlotsState = { targets: { actions: null, status: null, title: null }, crumbs: null }

/**
 * The slots live in a store, so the context value never changes. The bar fills its slots as soon as it mounts, while blocks
 * of the page may still wait for their code: a context that changed then would make React drop the text the server sent for
 * those blocks and show their placeholders until the code arrives.
 */
function createSlots() {
  let state = EMPTY
  const listeners = new Set<() => void>()
  const set = (next: SlotsState) => {
    state = next
    listeners.forEach((listener) => listener())
  }
  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setTarget: (name: SlotName, element: HTMLElement | null) => {
      if (state.targets[name] !== element) set({ ...state, targets: { ...state.targets, [name]: element } })
    },
    setCrumbs: (crumbs: Crumb[] | null) => {
      if (state.crumbs !== crumbs) set({ ...state, crumbs })
    },
    /** Asked before the focus layout's Exit link navigates; returning false stops it. */
    exitGuard: { current: null } as React.RefObject<(() => boolean) | null>,
  }
}

const SlotsContext = React.createContext<ReturnType<typeof createSlots> | null>(null)

export function SlotsProvider({ children }: { children: React.ReactNode }) {
  const [slots] = React.useState(createSlots)
  return <SlotsContext.Provider value={slots}>{children}</SlotsContext.Provider>
}

export function useSlots() {
  const value = React.useContext(SlotsContext)
  if (!value) throw new Error('useSlots must be used inside a SlotsProvider')
  return value
}

function useSlotTargets() {
  const { subscribe, get } = useSlots()
  return React.useSyncExternalStore(subscribe, () => get().targets, () => EMPTY.targets)
}

/** The breadcrumbs the page on screen set itself, or null. */
export function usePageCrumbs() {
  const { subscribe, get } = useSlots()
  return React.useSyncExternalStore(subscribe, () => get().crumbs, () => EMPTY.crumbs)
}

/** A place in a top bar where pages can put things. Rendered by the bar, filled by PageHeader. */
export function SlotTarget({ name, className }: { name: SlotName; className?: string }) {
  const { setTarget } = useSlots()
  const ref = React.useCallback((element: HTMLDivElement | null) => setTarget(name, element), [name, setTarget])
  return <div ref={ref} className={className} />
}

/**
 * What a page tells the top bar: its actions (a primary button, a secondary one, an overflow
 * menu) and, when the URL alone cannot name it, its breadcrumbs. Render it anywhere in a page;
 * it draws nothing in place.
 *
 *   <PageHeader crumbs={[{ label: 'Mock exams', href: '...' }, { label: exam.name }]}
 *               actions={<Button>New mock exam</Button>} />
 */
export function PageHeader({ crumbs, actions }: { crumbs?: Crumb[]; actions?: React.ReactNode }) {
  const { setCrumbs } = useSlots()
  const targets = useSlotTargets()
  const crumbsKey = crumbs ? JSON.stringify(crumbs) : ''

  React.useEffect(() => {
    setCrumbs(crumbsKey ? (JSON.parse(crumbsKey) as Crumb[]) : null)
    return () => setCrumbs(null)
  }, [crumbsKey, setCrumbs])

  return actions && targets.actions ? createPortal(actions, targets.actions) : null
}

/** Focus layout version: a title, a status (timer, save state) and actions. */
export function FocusHeader({
  title,
  status,
  actions,
}: {
  title?: React.ReactNode
  status?: React.ReactNode
  actions?: React.ReactNode
}) {
  const targets = useSlotTargets()
  return (
    <>
      {title && targets.title ? createPortal(title, targets.title) : null}
      {status && targets.status ? createPortal(status, targets.status) : null}
      {actions && targets.actions ? createPortal(actions, targets.actions) : null}
    </>
  )
}

/**
 * Lets a focus page confirm before the Exit link leaves it. The guard returns true to let the
 * navigation go ahead, or false to stop it (and, for example, open a confirm dialog).
 */
export function useFocusExitGuard(guard: (() => boolean) | null) {
  const { exitGuard: exitGuardRef } = useSlots()
  React.useEffect(() => {
    exitGuardRef.current = guard
    return () => {
      exitGuardRef.current = null
    }
  }, [exitGuardRef, guard])
}
