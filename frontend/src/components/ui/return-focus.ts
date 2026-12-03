'use client'

import * as React from 'react'

/**
 * Gives the focus back to what opened a dialog, sheet or the command palette when it closes.
 *
 * Radix's modal dialog returns the focus only to its own `Dialog.Trigger`, and no overlay here has one: they open from
 * a menu item (which is gone by the time the dialog closes), from a keyboard shortcut, from another overlay, or from
 * code. Without this the focus fell to the page itself, and a keyboard or screen reader user lost their place
 * (WF10.focus-returns, WF10.palette-focus-returns, finding 100).
 *
 * The opener comes from a short history of what was focused or pressed, not from `document.activeElement` when the
 * overlay mounts: when a menu item opens a dialog the menu may already be gone or still closing, and Safari does not
 * focus a button that is clicked. A menu item stands for the button that opened its menu. The history is read when the
 * overlay closes, newest first:
 * - an element still on the page is the opener;
 * - one that was inside an overlay that has since closed (the palette that ran a command) is passed over;
 * - one that is gone from the page (the row a dialog deleted) means the opener is gone: the focus goes to the main region.
 */

const HISTORY = 12
/** `seq` counts every entry ever made, so an overlay can tell what came before it after old entries are dropped. */
type Entry = { element: HTMLElement; inOverlay: boolean; seq: number }
const history: Entry[] = []
let seq = 0

const OVERLAY = '[role="dialog"], [role="alertdialog"]'
const PRESSABLE = 'button, a[href], input, select, textarea, summary, [role="button"], [role="menuitem"], [role="tab"], [tabindex]'

function standIn(element: HTMLElement): HTMLElement | null {
  const menu = element.closest('[role="menu"]')
  if (!menu) return element
  // Radix labels a menu with the button that opened it.
  const triggerId = menu.getAttribute('aria-labelledby')
  return triggerId ? document.getElementById(triggerId) : null
}

function remember(target: EventTarget | null, pressed: boolean) {
  if (!(target instanceof HTMLElement)) return
  const control = pressed ? target.closest<HTMLElement>(PRESSABLE) : target
  const element = control ? standIn(control) : null
  if (!element || element === document.body || history[history.length - 1]?.element === element) return
  history.push({ element, inOverlay: !!element.closest(OVERLAY), seq: ++seq })
  if (history.length > HISTORY) history.shift()
}

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => remember(event.target, false), true)
  document.addEventListener('pointerdown', (event) => remember(event.target, true), true)
}

/** Where the focus goes when an overlay closes that opened when the last entry was `openedAt`. */
function returnTarget(overlay: Element | null, openedAt: number): HTMLElement | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const { element, inOverlay, seq: entry } = history[i]
    if (entry > openedAt || overlay?.contains(element)) continue
    if (element.isConnected) return element
    if (!inOverlay) break
  }
  return document.getElementById('main')
}

type AutoFocusHandler = (event: Event) => void

/**
 * Handlers for a Radix dialog content's `onOpenAutoFocus` and `onCloseAutoFocus`. A caller's own handler runs first; if it
 * prevents the default (it moves the focus itself), the opener is left alone.
 */
export function useReturnFocus(onOpenAutoFocus?: AutoFocusHandler, onCloseAutoFocus?: AutoFocusHandler) {
  // The history as it stood when the overlay opened: what happened inside it later is not its opener.
  const openedAt = React.useRef(0)
  const overlay = React.useRef<Element | null>(null)
  return {
    onOpenAutoFocus: (event: Event) => {
      openedAt.current = seq
      overlay.current = event.currentTarget instanceof Element ? event.currentTarget : null
      onOpenAutoFocus?.(event)
    },
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      const target = returnTarget(overlay.current, openedAt.current)
      overlay.current = null
      if (!target) return
      event.preventDefault()
      target.focus({ preventScroll: true })
    },
  }
}
