import { formatDueLabel } from '@/lib/format'
import { cn } from '@/lib/utils'

/** "Due today" or "Due 2 days ago", in the warning tone. */
export function DueLabel({ daysLate, className }: { daysLate: number; className?: string }) {
  return <span className={cn('whitespace-nowrap text-warning-soft-fg', className)}>{formatDueLabel(daysLate)}</span>
}
