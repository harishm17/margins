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
export function focusElement(element: HTMLElement | null | undefined, { scroll = true }: { scroll?: boolean } = {}): boolean {
  if (!element || !shown(element)) return false
  if (!element.matches(FOCUSABLE) && !element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1')
  element.focus({ preventScroll: true })
  if (scroll) bringIntoView(element.closest<HTMLElement>('[data-focus-block]') ?? element)
  return document.activeElement === element
}

/** The text a screen reader would read in `element`: no controls, nothing hidden from it, and no TeX source beside a formula. */
function spokenText(element: HTMLElement): string {
  const parts: string[] = []
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement?.closest('[aria-hidden="true"], button, annotation')) parts.push(walker.currentNode.nodeValue ?? '')
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

let lateResult: HTMLElement | null = null
let clearing: ReturnType<typeof setTimeout> | undefined

/** The one live region for results that come after the student has moved on. In the page before it is needed: one that arrives with its text is often not read. */
function lateResultRegion(): HTMLElement {
  if (!lateResult?.isConnected) {
    lateResult = document.createElement('div')
    lateResult.className = 'sr-only'
    lateResult.setAttribute('aria-live', 'polite')
    lateResult.dataset.lateResult = ''
    document.body.append(lateResult)
  }
  return lateResult
}

/** Reads `text` out once, without moving anything. It leaves the page soon after, so nobody comes across a second copy of the result. */
function announce(text: string): void {
  lateResultRegion().textContent = text
  clearTimeout(clearing)
  clearing = setTimeout(() => lateResultRegion().replaceChildren(), 5000)
}

let inputs = 0
let counting = false
const countInput = (event: Event) => {
  if (!(event instanceof KeyboardEvent && event.repeat)) inputs += 1
}

/**
 * Call it when the student does something whose result comes later (a reply, a saved grade). The function it returns says
 * whether they are still waiting where they were: false once they have scrolled, pressed a key or a button, or tapped. A late
 * result may only move the page for a student who stayed.
 */
export function studentStays(): () => boolean {
  if (!counting) {
    counting = true
    for (const name of ['wheel', 'touchmove', 'pointerdown', 'keydown']) window.addEventListener(name, countInput, { capture: true, passive: true })
  }
  lateResultRegion()
  const then = inputs
  return () => inputs === then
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
 * A result that had to be waited for passes `stays` (from `studentStays`, taken when the student asked): one who has since
 * moved on keeps their place, and gets focus back, without a scroll, only when what they were on has gone. When focus stays
 * where they are, the target's text (or `say`, where the target is only the next control) is read out once instead.
 * An element that takes focus is read out for it: it is not also a live region (`role="status"`), or it is read twice.
 */
export function useFocusRequest() {
  const targets = React.useRef(new Map<string, HTMLElement>())
  const pending = React.useRef<{ name: string; stays?: () => boolean; say?: string } | null>(null)
  const [asked, setAsked] = React.useState(0)

  React.useEffect(() => {
    const wanted = pending.current
    pending.current = null
    if (!wanted) return
    const stayed = wanted.stays?.() ?? true
    const elsewhere = document.activeElement !== null && document.activeElement !== document.body
    const target = targets.current.get(wanted.name)
    if (stayed || !elsewhere) focusElement(target, { scroll: stayed })
    else if (target) announce(wanted.say ?? spokenText(target))
  }, [asked])

  const register = React.useCallback(
    (name: string) => (element: HTMLElement | null) => {
      if (element) targets.current.set(name, element)
      else targets.current.delete(name)
    },
    []
  )
  const request = React.useCallback((name: string, stays?: () => boolean, say?: string) => {
    pending.current = { name, stays, say }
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
