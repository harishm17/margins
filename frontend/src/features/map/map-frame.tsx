'use client'

import * as React from 'react'

/**
 * The map's scrolling frame. A map wider than its frame opens with the chosen idea (or, with none chosen, the one to start
 * with) in the middle, not on whatever happens to be at its left edge.
 */
export function MapFrame({ label, focusId, children }: { label: string; focusId: string | null; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const frame = ref.current
    const node = focusId ? frame?.querySelector(`[data-node-link="${CSS.escape(focusId)}"]`) : null
    if (!frame || !node || frame.scrollWidth <= frame.clientWidth) return
    const box = node.getBoundingClientRect()
    const at = frame.getBoundingClientRect()
    // Already whole on the screen: a choice made on the map does not move it under the pointer.
    if (frame.scrollLeft > 0 && box.left >= at.left && box.right <= at.right) return
    frame.scrollLeft += box.left + box.width / 2 - (at.left + at.width / 2)
  }, [focusId])
  return (
    <div
      ref={ref}
      role="region"
      aria-label={`${label}, scrolls sideways`}
      tabIndex={0}
      className="scroll-cue-x overflow-x-auto overflow-y-hidden rounded-card border border-border outline-none focus-visible:ring-2 focus-visible:ring-fg"
    >
      {children}
    </div>
  )
}
