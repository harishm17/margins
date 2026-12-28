import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { MagnifyingGlass, X } from '@phosphor-icons/react/dist/ssr'
import { IconButton } from '@/components/ui/icon-button'
import { Kbd } from '@/components/ui/kbd'

/** The search box's look and words, the same before and after the palette's code is here. */
export const paletteInput = {
  placeholder: 'Search courses, topics and files',
  className: 'h-full min-w-0 flex-1 bg-transparent text-[15px] max-sm:text-[16px] text-fg outline-none placeholder:text-fg-3',
}

/** The palette's top row, around its search box. */
export function PaletteHeader({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-12 items-center gap-3 border-b border-border px-4">
      <MagnifyingGlass aria-hidden="true" className="size-[18px] shrink-0 text-fg-3" />
      {children}
      <Kbd>Esc</Kbd>
      {/* No Esc key on a phone: a button closes the search there. */}
      <DialogPrimitive.Close asChild>
        <IconButton label="Close search" icon={<X />} noTooltip className="-mr-2 sm:hidden" />
      </DialogPrimitive.Close>
    </div>
  )
}
