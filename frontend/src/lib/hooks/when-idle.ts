/** Runs `task` once the page has nothing more urgent to do (within a few seconds). Returns how to call it off. */
export function whenIdle(task: () => void): () => void {
  // Safari has no requestIdleCallback.
  if (typeof window.requestIdleCallback !== 'function') {
    const timer = window.setTimeout(task, 1500)
    return () => window.clearTimeout(timer)
  }
  const handle = window.requestIdleCallback(task, { timeout: 4000 })
  return () => window.cancelIdleCallback(handle)
}
