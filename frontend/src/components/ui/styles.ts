/** Class strings shared by several primitives, so they stay identical. */

/** Floating surfaces: popover, dropdown, select, hover card. */
export const floatingSurface =
  'z-popper rounded-card border border-border bg-surface text-fg shadow-float'

/** Enter and leave animation for Radix popper content (uses its transform origin variable). */
export const popperMotion =
  'origin-(--radix-popper-transform-origin) data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out'

/**
 * The touch hit-target contract. Under a coarse pointer (any width) every control a finger can press
 * is at least 44px tall; with a mouse it keeps its compact size. Button, IconButton, Input,
 * Select, SegmentedControl, Tabs and menu rows follow it with `pointer-coarse:h-11` or `pointer-coarse:min-h-11`;
 * a feature that draws its own control uses these strings instead of choosing a number.
 */
/** A row that is its own box (a link or button in a list or footer): 44px under a coarse pointer, centred text. */
export const touchRow = 'pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center'
/** An inline link inside a sentence: the text stays put, an invisible 44px strip under a coarse pointer is the hit area. */
export const touchInlineHit =
  'relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:h-11 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-[""]'
/** A link that stands on its own line or beside other links (not inside a sentence): a real 44px box under a coarse pointer. */
export const touchStandaloneLink = 'pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center'
/** Entry text is 16px on a phone, so iOS does not zoom the page when a field gets focus. */
export const phoneEntryText = 'max-sm:text-[16px]'

/** A row in a menu or list box. */
export const menuItem =
  'relative flex min-h-8 pointer-coarse:min-h-11 cursor-default select-none items-center gap-2 rounded-control px-2.5 py-1.5 text-[13.5px] leading-5 outline-none data-[disabled]:pointer-events-none data-[disabled]:text-fg-3 data-[highlighted]:bg-surface-2 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-fg-3'

/*
 * Disabled is drawn with explicit tokens, not by fading the enabled look: a faded accent button was 1.7:1
 * in the light theme. A disabled button is a flat grey fill (surface-3) with meta text (fg-3), which is
 * 4.6:1 in light and 4.7:1 in dark, with no border and no hover change, so it reads as "not available"
 * and its label stays readable. The "!" keeps the hover and focus colours from winning over it.
 * Disabled links and ghost buttons have no fill, only the meta text colour.
 */
export const DISABLED_FILL =
  'disabled:border-transparent disabled:bg-surface-3! disabled:text-fg-3! aria-disabled:border-transparent aria-disabled:bg-surface-3! aria-disabled:text-fg-3!'
export const DISABLED_TEXT = 'disabled:bg-transparent! disabled:text-fg-3! aria-disabled:bg-transparent! aria-disabled:text-fg-3!'
