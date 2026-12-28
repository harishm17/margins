'use client'

import * as React from 'react'
import { usePathname } from 'next/navigation'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { DialogOverlay } from '@/components/ui/dialog'
import { useReturnFocus } from '@/components/ui/return-focus'
import { loadAuthClient } from '@/lib/auth/browser'
import { whenIdle } from '@/lib/hooks/when-idle'
import { cn } from '@/lib/utils'
import { rememberId } from './palette-recent'
import { useShell } from './shell-provider'

/**
 * Ctrl or Cmd K. Topics, courses and actions from the nav index the layout already loaded. The list (and cmdk with it) is on
 * every page and rarely the reason for the visit, so it loads once the page is idle, or at once when the palette is asked
 * for; the dialog opens with it, so focus lands in the search box as before.
 */
export function CommandPalette() {
  const { paletteOpen, setPaletteOpen } = useShell()
  const [Body, setBody] = React.useState<React.ComponentType | null>(null)
  React.useEffect(() => {
    if (Body) return
    const load = () => {
      void loadAuthClient().catch(() => {})
      return import('./palette-body').then(
        (module) => setBody(() => module.PaletteBody),
        // Offline, or a tab from before a deploy: the next Ctrl K tries again.
        () => setPaletteOpen(false)
      )
    }
    if (paletteOpen) void load()
    else return whenIdle(load)
  }, [Body, paletteOpen, setPaletteOpen])
  const pathname = usePathname()
  // Opened from the keyboard, it has no trigger for Radix to give the focus back to.
  const returnFocus = useReturnFocus()
  React.useEffect(() => {
    const topicId = /^\/courses\/[^/]+\/topics\/([^/]+)/.exec(pathname)?.[1]
    if (topicId) rememberId(`topic:${topicId}`)
  }, [pathname])
  return (
    <DialogPrimitive.Root open={paletteOpen && Body !== null} onOpenChange={setPaletteOpen}>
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
          {Body ? <Body /> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
