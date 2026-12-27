/**
 * The sheet: a page on the left, its margin on the right of one thin rule. The left holds the student's material
 * or plan; the right holds what they try and what Margins says back. The landing page, Today and the study steps
 * all use it.
 *
 *   <div className={sheet.today.root}>          the rule belongs to the sheet, so it runs unbroken past every row
 *     <div className={sheet.today.row}>
 *       <div className={sheet.today.print}>
 *       <div className={sheet.today.margin}>
 *
 * The rule is drawn only while a margin block (`in-margin`) holds something: a line through empty space says nothing.
 * With no room for two columns it goes, and each margin block carries its own line and an indent instead.
 * Class strings and not components, so a page that is only server-rendered stays that way.
 */
const root =
  'relative w-full before:absolute before:inset-y-0 before:left-[calc(100%-var(--m))] before:hidden before:w-px before:bg-ink-line before:opacity-55 before:content-[""]'
const stacked = 'max-lg:mt-8 max-lg:border-l max-lg:border-ink-line max-lg:pl-4'

export const sheet = {
  landing: {
    root: `${root} mx-auto max-w-[1216px] lg:[--m:376px] lg:has-[.in-margin:not(:empty)]:before:block xl:[--m:400px]`,
    row: 'lg:grid lg:grid-cols-[minmax(0,1fr)_var(--m)]',
    print: 'min-w-0 lg:col-start-1 lg:pr-12 xl:pr-[72px]',
    margin: `in-margin min-w-0 lg:col-start-2 lg:pl-8 ${stacked}`,
  },
  /** Stacks later than the others: the sidebar stands beside it. */
  today: {
    root: `${root} max-w-[1140px] min-[1180px]:[--m:344px] min-[1180px]:has-[.in-margin:not(:empty)]:before:block`,
    row: 'min-[1180px]:grid min-[1180px]:grid-cols-[minmax(0,1fr)_var(--m)]',
    print: 'min-w-0 min-[1180px]:col-start-1 min-[1180px]:pr-12',
    margin:
      'in-margin min-w-0 min-[1180px]:col-start-2 min-[1180px]:pl-7 max-[1179px]:mt-9 max-[1179px]:border-l max-[1179px]:border-ink-line max-[1179px]:pl-4',
  },
  step: {
    root: `${root} max-w-[1216px] lg:[--m:320px] lg:has-[.in-margin:not(:empty)]:before:block min-[1180px]:[--m:400px]`,
    row: 'lg:grid lg:grid-cols-[minmax(0,1fr)_var(--m)]',
    print: 'min-w-0 lg:col-start-1 lg:pr-8 min-[1180px]:pr-12',
    margin: `in-margin min-w-0 lg:col-start-2 lg:pl-7 ${stacked}`,
  },
} as const

/**
 * A step of the topic page, on the element that also carries `data-sheet`: the page then leaves its own padding out, so the
 * rule starts at the tabs in every step. Tall enough on a wide screen for the rule to reach the bottom of the window.
 */
export const topicSheet = `${sheet.step.root} pt-5 pb-16 group-data-[attempt]/topic:max-sm:pt-3 group-data-[attempt]/topic:max-sm:pb-24 lg:min-h-[calc(var(--page-fill)-42px)] lg:pt-9`
