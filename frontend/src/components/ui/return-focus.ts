'use client'

import * as React from 'react'

/**
 * Gives the focus back to what opened a dialog, sheet or the command palette when it closes.
 *
 * Radix's modal dialog returns the focus only to its own `Dialog.Trigger`, and no overlay here has one: they open from
 * a menu item (which is gone by the time the dialog closes), from a keyboard shortcut, or from code. Without this the
 * focus fell to the page itself, and a keyboard or screen reader user lost their place (WF10.focus-returns,
 * WF10.palette-focus-returns, finding 100).
 *
 * The opener is the element focused last before the overlay opened, read from a short history of focus moves rather
 * than from `document.activeElement` at mount: when a menu item opens a dialog, the menu may already be gone (focus on
 * the page) or still closing (focus on the item). A menu item stands for the button that opened its menu.
 */

const HISTORY = 8
const history: HTMLElement[] = []

function standIn(element: HTMLElement): HTMLElement | null {
  const menu = element.closest('[role="menu"]')
  if (!menu) return element
  // Radix labels a menu with the button that opened it.
  const triggerId = menu.getAttribute('aria-labelledby')
  return triggerId ? document.getElementById(triggerId) : null
}

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target instanceof HTMLElement ? standIn(event.target) : null
      if (!target || target === document.body || history[history.length - 1] === target) return
      history.push(target)
      if (history.length > HISTORY) history.shift()
    },
    true
  )
}

/** The element focused last outside `overlay`, if it is still on the page. */
function openerOutside(overlay: Element): HTMLElement | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const element = history[i]
    if (!overlay.contains(element)) return element.isConnected ? element : null
  }
  return null
}

type AutoFocusHandler = (event: Event) => void

/**
 * Handlers for a Radix dialog content's `onOpenAutoFocus` and `onCloseAutoFocus`. A caller's own handler runs first; if it
 * prevents the default (it moves the focus itself), the opener is left alone.
 */
export function useReturnFocus(onOpenAutoFocus?: AutoFocusHandler, onCloseAutoFocus?: AutoFocusHandler) {
  const opener = React.useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus: (event: Event) => {
      opener.current = event.currentTarget instanceof Element ? openerOutside(event.currentTarget) : null
      onOpenAutoFocus?.(event)
    },
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      const target = opener.current
      opener.current = null
      if (!target?.isConnected) return
      event.preventDefault()
      target.focus({ preventScroll: true })
    },
  }
}
