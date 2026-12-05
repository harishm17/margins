/**
 * A request the student abandoned must stop the work it started in the AI service.
 *
 * A route that calls the model wraps its handler in `withClientSignal`, which keeps the request's abort signal
 * (it fires when the browser disconnects) for everything the handler awaits. Every call into the AI service builds
 * its signal with `callSignal(timeoutMs)`, which is that signal combined with the call's own timeout. The AI service
 * sees the connection drop and cancels the model call (its non-streaming routes poll for the disconnect), so a closed
 * tab stops costing money.
 *
 * This is one mechanism instead of a signal parameter through every layer: a call made outside a wrapped route (a
 * job, a script) just has its timeout. A test (client-signal.test.ts) fails if a route that reaches the model is not
 * wrapped, or if a client builds its own signal.
 *
 * A route that streams its answer lets go of the browser once the first words are sent: `finishAfterClientLeaves()`
 * makes every call of the request, the ones already running too, follow only its own timeout from then on. Text the
 * student has seen is then recorded (what help it was, that a worked example was given) even if they navigate away.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

type Client = { signal: AbortSignal; released: boolean }

const clientSignal = new AsyncLocalStorage<Client>()

/** Wrap a route handler: `export const POST = withClientSignal(async (request, ctx) => ...)`. */
export function withClientSignal<A extends [Request, ...unknown[]], R>(
  handler: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  return (...args: A) => clientSignal.run({ signal: args[0].signal, released: false }, () => handler(...args))
}

/** From now on the browser leaving no longer stops this request's calls to the AI service; their own timeouts still do. */
export function finishAfterClientLeaves(): void {
  const client = clientSignal.getStore()
  if (client) client.released = true
}

/** The signal for one call into the AI service: the timeout, and the client's disconnect when a wrapped route is running (until it lets go). */
export function callSignal(timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  const client = clientSignal.getStore()
  if (!client) return timeout
  const followed = new AbortController()
  const leave = () => {
    if (!client.released) followed.abort(client.signal.reason)
  }
  if (client.signal.aborted) leave()
  else client.signal.addEventListener('abort', leave, { once: true })
  return AbortSignal.any([followed.signal, timeout])
}
