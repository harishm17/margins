'use client'

import * as React from 'react'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** An element that is not drawn (hidden, or not in the page) cannot take focus. */
const shown = (element: HTMLElement) => element.getClientRects().length > 0

/**
 * Scrolls only as far as it takes to show `element` in the part of the screen no bar covers (`scroll-padding` on the page says
 * how much that is, see globals.css). One that is taller than that part is shown from its start: a result is read from its first
 * line, so landing on the end of it hides the verdict.
 */
export function bringIntoView(element: HTMLElement | null | undefined): void {
  if (!element || !shown(element)) return
  const page = getComputedStyle(document.documentElement)
  const free = window.innerHeight - (parseFloat(page.scrollPaddingTop) || 0) - (parseFloat(page.scrollPaddingBottom) || 0)
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  element.scrollIntoView?.({ block: element.getBoundingClientRect().height > free ? 'start' : 'nearest', behavior: calm ? 'auto' : 'smooth' })
}

/**
 * Moves keyboard focus to `element`, making it a focus target first when it is not one (a heading, a status line).
 * The page scrolls only as far as it takes to show it, or the `data-focus-block` around it: a short label that stands for a
 * whole question brings the question with it. Use it where the element that had focus has just gone, or
 * where a result has just appeared, so a keyboard or screen-reader student lands on what changed instead of on the page.
 */
export function focusElement(element: HTMLElement | null | undefined): boolean {
  if (!element || !shown(element)) return false
  if (!element.matches(FOCUSABLE) && !element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1')
  element.focus({ preventScroll: true })
  bringIntoView(element.closest<HTMLElement>('[data-focus-block]') ?? element)
  return document.activeElement === element
}

/** Goes to the place with this id, as a link to it would: the page shows it at the top, the keyboard goes on from there, and the address names it. */
export function jumpTo(id: string): void {
  const element = document.getElementById(id)
  if (!element) return
  if (!element.matches(FOCUSABLE) && !element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1')
  element.focus({ preventScroll: true })
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  element.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' })
  history.replaceState(null, '', `#${id}`)
}

/** The first focusable element after `from` in the page, outside it. For when `from` is about to leave the page. */
export function nextFocusableAfter(from: HTMLElement): HTMLElement | null {
  for (const candidate of document.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    if (from.contains(candidate)) continue
    if (from.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING && shown(candidate)) return candidate
  }
  return null
}

/**
 * Focus on request: give each target a name with `register(name)` (a ref callback), and call `request(name)` from the
 * handler that changes the page. Focus moves once the change has been drawn, to that element if it is there by then.
 */
export function useFocusRequest() {
  const targets = React.useRef(new Map<string, HTMLElement>())
  const pending = React.useRef<string | null>(null)
  const [asked, setAsked] = React.useState(0)

  React.useEffect(() => {
    const name = pending.current
    pending.current = null
    if (name) focusElement(targets.current.get(name))
  }, [asked])

  const register = React.useCallback(
    (name: string) => (element: HTMLElement | null) => {
      if (element) targets.current.set(name, element)
      else targets.current.delete(name)
    },
    []
  )
  const request = React.useCallback((name: string) => {
    pending.current = name
    setAsked((value) => value + 1)
  }, [])
  return { register, request }
}

/**
 * Focuses `ref`'s element when `value` becomes another one, not when the page first shows it. For one question at a time: after
 * Next, the keyboard goes on from the top of the new question instead of from the button under it.
 */
export function useFocusOnChange(value: unknown, ref: React.RefObject<HTMLElement | null>) {
  const last = React.useRef(value)
  React.useEffect(() => {
    if (last.current === value) return
    last.current = value
    focusElement(ref.current)
  }, [value, ref])
}

/** Focuses `ref`'s element when it first shows (if `when` is true then) and each time `when` turns true again. */
export function useFocusWhen(when: boolean, ref: React.RefObject<HTMLElement | null>) {
  React.useEffect(() => {
    if (when) focusElement(ref.current)
  }, [when, ref])
}
