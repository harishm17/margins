'use client'

import * as React from 'react'
import { usePathname } from 'next/navigation'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { DialogOverlay } from '@/components/ui/dialog'
import { useReturnFocus } from '@/components/ui/return-focus'
import { loadAuthClient } from '@/lib/auth/browser'
import { whenIdle } from '@/lib/hooks/when-idle'
import { cn } from '@/lib/utils'
import type { Caret, PaletteBody } from './palette-body'
import { rememberId } from './palette-recent'
import { PaletteHeader, paletteInput } from './palette-header'
import { useOverlayOpen, useShell } from './shell-provider'

/**
 * Ctrl or Cmd K. Topics, courses and actions from the nav index the layout already loaded. The list (and cmdk with it) is on
 * every page and rarely the reason for the visit, so it loads once the page is idle, or at once when the palette is asked
 * for. The dialog does not wait for it: a search box of its own takes the keys meanwhile, which would otherwise reach the
 * page's shortcuts, and hands its text over.
 */
export function CommandPalette() {
  const { overlays } = useShell()
  const open = useOverlayOpen('palette')
  const [Body, setBody] = React.useState<typeof PaletteBody | null>(null)
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    if (Body) return
    const load = () => {
      void loadAuthClient().catch(() => {})
      setFailed(false)
      // It fails offline, or in a tab from before a deploy: the next Ctrl K tries again.
      void import('./palette-body').then(
        (module) => setBody(() => module.PaletteBody),
        () => setFailed(true)
      )
    }
    if (open) load()
    else return whenIdle(load)
  }, [Body, open])
  const pathname = usePathname()
  // Opened from the keyboard, it has no trigger for Radix to give the focus back to.
  const returnFocus = useReturnFocus()
  React.useEffect(() => {
    const topicId = /^\/courses\/[^/]+\/topics\/([^/]+)/.exec(pathname)?.[1]
    if (topicId) rememberId(`topic:${topicId}`)
  }, [pathname])
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => overlays.set('palette', next)}>
      <DialogPrimitive.Portal>
        <DialogOverlay />
        <DialogPrimitive.Content
          {...returnFocus}
          aria-describedby={undefined}
          className={cn(
            'fixed inset-x-0 top-[20vh] z-modal mx-auto w-[calc(100%-32px)] max-w-[600px] overflow-hidden outline-none',
            'rounded-card border border-border bg-surface shadow-float',
            'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out'
          )}
        >
          <DialogPrimitive.Title className="sr-only">Search and commands</DialogPrimitive.Title>
          <PaletteContent Body={Body} failed={failed} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** The palette, or its search box alone until the palette's code is here. Mounted while the dialog is open, so each opening starts empty. */
function PaletteContent({ Body, failed }: { Body: typeof PaletteBody | null; failed: boolean }) {
  const [early, setEarly] = React.useState(Body ? null : '')
  const caretRef = React.useRef<Caret>([0, 0])
  const noteCaret = ({ currentTarget: { selectionStart, selectionEnd } }: React.SyntheticEvent<HTMLInputElement>) => {
    caretRef.current = [selectionStart ?? 0, selectionEnd ?? 0]
  }
  // Swapping the box would end a composition that is still open (Chinese, Japanese and Korean input).
  const [composing, setComposing] = React.useState(false)
  // A screen reader reads a change in a live region, not one that arrives with its text: the words come a moment later.
  const message = failed ? 'Search did not load. Check your connection, then close this and try again.' : 'Loading your courses, topics and files.'
  const [said, setSaid] = React.useState('')
  const waiting = !Body
  React.useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setSaid(message), 150)
    return () => clearTimeout(timer)
  }, [message, waiting])
  if (Body && !composing) return <Body early={early} caretRef={caretRef} />
  return (
    <>
      <PaletteHeader>
        <input
          type="text"
          aria-label="Search and commands"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={early ?? ''}
          onChange={(event) => {
            noteCaret(event)
            setEarly(event.target.value)
          }}
          onSelect={noteCaret}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => {
            // Firefox sends the word's last input event after this one, when this box may be gone.
            noteCaret(event)
            setEarly(event.currentTarget.value)
            setComposing(false)
          }}
          {...paletteInput}
        />
      </PaletteHeader>
      <p role="status" className="px-3 py-8 text-center text-small text-fg-2">
        {said || '\u00a0'}
      </p>
    </>
  )
}
