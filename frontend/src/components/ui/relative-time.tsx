'use client'

import { formatDueLabel } from '@/lib/format'
import { cn } from '@/lib/utils'

/** "Due today" or "Due 2 days ago", in the warning tone. */
export function DueLabel({ dueAt, className }: { dueAt: string; className?: string }) {
  return (
    <span suppressHydrationWarning className={cn('whitespace-nowrap text-warning-soft-fg', className)}>
      {formatDueLabel(dueAt)}
    </span>
  )
}
