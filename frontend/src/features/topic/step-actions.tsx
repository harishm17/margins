import * as React from 'react'
import { cn } from '@/lib/utils'

/**
 * The main button of a study step and the quiet choice beside it. While an attempt is open on a phone they stay in reach in a
 * bar at the bottom of the screen (the tab bar is put away then); everywhere else they sit under the work they belong to.
 */
export function StepActions({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-1 gap-y-2 sm:gap-x-3',
        className,
        'group-data-[attempt]/topic:max-sm:fixed group-data-[attempt]/topic:max-sm:inset-x-0 group-data-[attempt]/topic:max-sm:bottom-0 group-data-[attempt]/topic:max-sm:z-sticky group-data-[attempt]/topic:max-sm:mt-0',
        'group-data-[attempt]/topic:max-sm:border-t group-data-[attempt]/topic:max-sm:border-border group-data-[attempt]/topic:max-sm:bg-surface group-data-[attempt]/topic:max-sm:px-4 group-data-[attempt]/topic:max-sm:pt-2.5 max-[379px]:[&>button]:px-3',
        'group-data-[attempt]/topic:max-sm:pb-[max(0.625rem,env(safe-area-inset-bottom))]'
      )}
    >
      {children}
    </div>
  )
}
