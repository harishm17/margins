import { Page } from '@/components/shell/page'
import { sheet } from '@/components/ui/margin-sheet'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * The loading shapes of the pages that read "today": Home, a course's Today, the Plan and Review.
 * Each follows the real page's blocks and heights, so the page that replaces it does not move what is
 * already on screen. They are also what the page shows for the first request of a browser whose time
 * zone is not known yet (see server/timezone.ts), so a plan is never drawn for the wrong day first. The
 * root carries a key so React rebuilds the page instead of reusing the skeleton's elements: reused
 * elements that change size count as layout shift.
 */

function Intro({ titleWidth = 'w-24', description = 'w-96' }: { titleWidth?: string; description?: string }) {
  return (
    <div className="mb-8">
      <Skeleton className={`h-8 ${titleWidth} rounded-chip`} />
      <Skeleton className={`mt-1 h-[22px] ${description} max-w-full rounded-chip`} />
    </div>
  )
}

const rowWidths = ['w-3/5', 'w-2/5', 'w-1/2', 'w-1/3']

/** Rows with a line between them, as the lists on these pages are drawn. */
function Rows({ count, height = 'h-[41px]' }: { count: number; height?: string }) {
  return (
    <div className="border-t border-border-strong">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={`flex items-center justify-between gap-6 border-b border-border ${height}`}>
          <Skeleton className={`h-4 rounded-chip ${rowWidths[index % rowWidths.length]}`} />
          <Skeleton className="h-4 w-12 rounded-chip" />
        </div>
      ))}
    </div>
  )
}

/** The first task of a page: its rule, its name and reason, and its button. */
function Task() {
  return (
    <div className="flex justify-between gap-6 border-t-2 border-border-strong py-6">
      <div className="min-w-0 flex-1">
        <Skeleton className="h-7 w-3/5 rounded-chip" />
        <Skeleton className="mt-1 h-[22px] w-4/5 rounded-chip" />
      </div>
      <Skeleton className="h-10 w-36 shrink-0 max-sm:hidden" />
    </div>
  )
}

export function HomeSkeleton() {
  return (
    <Page key="loading-shape" width="focus">
      <div role="status" aria-busy="true" aria-label="Loading">
        <div className="mb-8 flex items-start justify-between gap-6">
          <div>
            <Skeleton className="h-8 w-64 rounded-chip" />
            <Skeleton className="mt-1 h-[22px] w-44 rounded-chip" />
          </div>
          <Skeleton className="h-[34px] w-32" />
        </div>
        <Task />
        <Skeleton className="mb-3 mt-10 h-6 w-24 rounded-chip" />
        <Rows count={3} height="h-[67px]" />
      </div>
    </Page>
  )
}

/** Today: the title and its line, the day's tasks, the ideas in the margin, then the days and the topics. */
export function TodaySkeleton() {
  return (
    <Page key="loading-shape" width="sheet">
      <div role="status" aria-busy="true" aria-label="Loading" className={`${sheet.today.root} min-h-(--page-fill) pb-16 pt-4`}>
        <div className={sheet.today.row}>
          <div className={sheet.today.print}>
            <Skeleton className="h-[34px] w-72 max-w-full rounded-chip" />
            <Skeleton className="mt-1 h-6 w-80 max-w-full rounded-chip" />
            <Skeleton className="mt-9 h-[26px] w-20 rounded-chip" />
            <div className="mt-3.5">
              <Task />
            </div>
            <Rows count={2} height="h-[65px]" />
            <Skeleton className="mb-2.5 mt-10 h-[26px] w-40 rounded-chip" />
            <Rows count={6} />
          </div>
          <div className={`${sheet.today.margin} min-[1180px]:pt-[101px]`}>
            <Skeleton className="h-[26px] w-44 rounded-chip" />
            <div className="mt-4">
              {Array.from({ length: 3 }, (_, index) => (
                <div key={index} className="border-b border-border py-4 first:pt-0 last:border-b-0">
                  <Skeleton className="h-[22px] w-2/3 rounded-chip" />
                  <Skeleton className="mt-1 h-[22px] w-full rounded-chip" />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </Page>
  )
}

/** A plan: the heading, "This week" with today and the days after it open, then lines for the days that follow. */
export function PlanSkeleton() {
  return (
    <Page key="loading-shape">
      <div role="status" aria-busy="true" aria-label="Loading">
        <div className="mb-8 flex items-start justify-between gap-6">
          <div className="min-w-0 flex-1">
            <Skeleton className="h-8 w-24 rounded-chip" />
            <Skeleton className="mt-1 h-[22px] w-96 max-w-full rounded-chip" />
          </div>
          <Skeleton className="h-[34px] w-44 max-sm:hidden" />
        </div>
        <div className="mt-6 flex flex-col gap-10">
          <div>
            <Skeleton className="mb-3 h-[26px] w-32 rounded-chip" />
            <Task />
          </div>
          <div>
            <Skeleton className="mb-3 h-[26px] w-40 rounded-chip" />
            <Rows count={7} height="h-[45px]" />
          </div>
        </div>
      </div>
    </Page>
  )
}

export function ReviewSkeleton() {
  return (
    <Page key="loading-shape" width="sheet">
      <div role="status" aria-busy="true" aria-label="Loading" className={`${sheet.today.root} min-h-(--page-fill) pb-16 pt-4`}>
        <div className={sheet.today.row}>
          <div className={sheet.today.print}>
            <Intro titleWidth="w-28" description="w-80" />
            <Task />
            <Skeleton className="mb-3 mt-10 h-[26px] w-44 rounded-chip" />
            <Rows count={3} height="h-[88px]" />
          </div>
        </div>
      </div>
    </Page>
  )
}
