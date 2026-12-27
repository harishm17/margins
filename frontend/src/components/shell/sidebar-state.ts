'use client'

import { useLayoutEffect, useSyncExternalStore } from 'react'
import { isStudyPath, SIDEBAR_KEY, STUDY_SIDEBAR_FITS, STUDY_SIDEBAR_KEY } from '@/config/sidebar'

/**
 * Whether the desktop sidebar is collapsed to its rail. The truth is `data-sidebar` on <html>
 * (CSS reads it, so the right width is there from first paint); it is persisted in
 * localStorage and restored by SIDEBAR_INIT_SCRIPT (config/sidebar.ts) before the page paints.
 * A topic page starts as the rail where the labelled sidebar does not fit beside the work, and remembers its own choice;
 * every other page shares the other one.
 */

const EVENT = 'margins:sidebar-change'

const subscribe = (callback: () => void) => {
  window.addEventListener(EVENT, callback)
  return () => window.removeEventListener(EVENT, callback)
}

export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset.sidebar === 'collapsed',
    () => false
  )
}

const keyFor = (study: boolean) => (study ? STUDY_SIDEBAR_KEY : SIDEBAR_KEY)

function show(collapsed: boolean) {
  document.documentElement.dataset.sidebar = collapsed ? 'collapsed' : 'expanded'
  window.dispatchEvent(new Event(EVENT))
}

export function setSidebarCollapsed(collapsed: boolean, pathname: string) {
  try {
    localStorage.setItem(keyFor(isStudyPath(pathname)), collapsed ? 'collapsed' : 'expanded')
  } catch {
    // Private mode: the choice just lasts until the student moves to another kind of page.
  }
  show(collapsed)
}

/** Moving between a topic and the rest of the app swaps the sidebar for the one that kind of page uses, before it paints. */
export function useSidebarForPage(pathname: string) {
  const study = isStudyPath(pathname)
  useLayoutEffect(() => {
    const fits = window.matchMedia(STUDY_SIDEBAR_FITS)
    const apply = () => {
      let saved: string | null = null
      try {
        saved = localStorage.getItem(keyFor(study))
      } catch {
        // Private mode: the default for this kind of page.
      }
      show(saved ? saved === 'collapsed' : study && !fits.matches)
    }
    apply()
    // Only a topic page's default depends on the width, and only until the student has chosen.
    if (!study) return
    fits.addEventListener('change', apply)
    return () => fits.removeEventListener('change', apply)
  }, [study])
}
