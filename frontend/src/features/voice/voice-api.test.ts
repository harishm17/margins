import assert from 'node:assert/strict'
import { it, mock } from 'node:test'
import { createVoiceSession, getVoiceUsage, patchVoiceSession } from './voice-api'

// Bug (Dec 2026): End, then "Start again" at once: the lobby read the usage before the server had closed the practice,
// so it offered "Start here instead" for the student's own finished one.
it('reads the usage and starts a practice only after the one just ended is closed on the server', async () => {
  const requests: string[] = []
  let closed = (_: Response) => {}
  mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push(`${method} ${url}`)
    return method === 'PATCH' ? new Promise<Response>((resolve) => (closed = resolve)) : Promise.resolve(Response.json({}))
  })

  void patchVoiceSession({ sessionId: 's1', status: 'ended' })
  const waiting = Promise.all([getVoiceUsage(), createVoiceSession({} as Parameters<typeof createVoiceSession>[0])])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(requests, ['PATCH /api/voice/session'])

  closed(Response.json({}))
  await waiting
  assert.deepEqual(requests.slice(1).sort(), ['GET /api/voice/usage', 'POST /api/voice/session'])
})
