'use client'

import * as React from 'react'
import { usePathname } from 'next/navigation'
import type { NavCourse } from '@/server/queries/courses'
import { SlotsProvider } from './slots'

export type ShellUser = { name: string | null; email: string }

type ShellValue = {
  user: ShellUser
  nav: NavCourse[]
  /** The deployment has a sample course and the account has no course yet: the course menu offers to add it. */
  sampleOffered: boolean
  overlays: Overlays
  /** True while any study attempt (quiz, recall, practice, ...) is open. Phones hide the app bar and course tabs then. */
  attemptActive: boolean
  setAttemptCount: React.Dispatch<React.SetStateAction<number>>
}

type Overlay = 'nav' | 'palette' | 'shortcuts'

/**
 * Which of the shell's overlays are open. A store, like the top bar's slots (slots.tsx): they open at once, on a key or a
 * tap, and a context value that changed then would make React drop the server's text of a study step whose code is not here
 * yet. `useOverlayOpen` reads one.
 */
function createOverlays() {
  const open: Record<Overlay, boolean> = { nav: false, palette: false, shortcuts: false }
  const listeners = new Set<() => void>()
  return {
    isOpen: (name: Overlay) => open[name],
    set: (name: Overlay, value: boolean) => {
      if (open[name] === value) return
      open[name] = value
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
type Overlays = ReturnType<typeof createOverlays>

const ShellContext = React.createContext<ShellValue | null>(null)

export function useShell(): ShellValue {
  const value = React.useContext(ShellContext)
  if (!value) throw new Error('useShell must be used inside the app shell')
  return value
}

export function useOverlayOpen(name: Overlay): boolean {
  const { overlays } = useShell()
  return React.useSyncExternalStore(
    overlays.subscribe,
    () => overlays.isOpen(name),
    () => false
  )
}

/**
 * Tells the shell that an attempt is open while `active` is true. A counter, so two attempts that overlap for a render
 * (one unmounting as the next mounts) never leave the bar hidden or show it early. Phones then hide the app bar and the
 * course tabs; desktop keeps the sidebar. A transition, so blocks of the page that still wait for their code keep the text
 * the server sent.
 */
export function useShellAttempt(active: boolean) {
  const { setAttemptCount } = useShell()
  React.useEffect(() => {
    if (!active) return
    React.startTransition(() => setAttemptCount((count) => count + 1))
    return () => React.startTransition(() => setAttemptCount((count) => Math.max(0, count - 1)))
  }, [active, setAttemptCount])
}

const isTyping = (target: EventTarget | null) => {
  const el = target as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
}

/** Shell state (menus, palette, dialogs), the server-provided nav index, and the global keys. */
export function ShellProvider({
  user,
  nav,
  sampleOffered = false,
  children,
}: {
  user: ShellUser
  nav: NavCourse[]
  sampleOffered?: boolean
  children: React.ReactNode
}) {
  const [overlays] = React.useState(createOverlays)
  const [attemptCount, setAttemptCount] = React.useState(0)
  const attemptActive = attemptCount > 0
  const pathname = usePathname()

  // The document flag lets CSS drop the bar's height (`--topbar-height`) for sticky offsets while the bar is hidden.
  React.useEffect(() => {
    document.documentElement.toggleAttribute('data-shell-attempt', attemptActive)
    return () => document.documentElement.removeAttribute('data-shell-attempt')
  }, [attemptActive])

  // A navigation closes the mobile menu.
  React.useEffect(() => overlays.set('nav', false), [overlays, pathname])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        overlays.set('palette', !overlays.isOpen('palette'))
        return
      }
      if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey && !isTyping(event.target)) {
        event.preventDefault()
        overlays.set('shortcuts', true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [overlays])

  const value = React.useMemo(
    () => ({ user, nav, sampleOffered, overlays, attemptActive, setAttemptCount }),
    [user, nav, sampleOffered, overlays, attemptActive]
  )

  return (
    <ShellContext.Provider value={value}>
      <SlotsProvider>{children}</SlotsProvider>
    </ShellContext.Provider>
  )
}
