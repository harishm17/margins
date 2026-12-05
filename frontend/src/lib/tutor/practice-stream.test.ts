import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callSignal, withClientSignal } from '@/lib/ai-service/client-signal'
import { streamAfterFirstSentence } from './practice-stream'

const lines = async (stream: ReadableStream<Uint8Array>) => {
  const text = await new Response(stream).text()
  return text.trim().split('\n').map((line) => JSON.parse(line))
}
const finalOf = async (settled: { ok: boolean; value?: unknown }) => (settled.ok ? { type: 'done', body: settled.value } : { type: 'error', status: 503, code: 'LLM_UNAVAILABLE' })

test('a run that ends before any sentence is answered as plain JSON would be', async () => {
  const started = await streamAfterFirstSentence(async () => 'stale', finalOf)
  assert.deepEqual(started, { kind: 'settled', settled: { ok: true, value: 'stale' } })
  const failed = await streamAfterFirstSentence(async () => { throw new Error('down') }, finalOf)
  assert.equal(failed.kind === 'settled' && failed.settled.ok, false)
})

test('sentences are sent in order, then the final event', async () => {
  const started = await streamAfterFirstSentence(async (onSentence) => {
    onSentence('Look again at step 2.')
    await new Promise((resolve) => setTimeout(resolve, 5))
    onSentence('Which number did you start from?')
    return { reply: 'both' }
  }, finalOf)
  assert.equal(started.kind, 'stream')
  if (started.kind !== 'stream') return
  assert.deepEqual(await lines(started.stream), [
    { type: 'sentence', text: 'Look again at step 2.' },
    { type: 'sentence', text: 'Which number did you start from?' },
    { type: 'done', body: { reply: 'both' } },
  ])
})

test('a failure after the first sentence ends the stream with an error event, not a status code', async () => {
  const started = await streamAfterFirstSentence(async (onSentence) => {
    onSentence('One sentence.')
    await new Promise((resolve) => setTimeout(resolve, 5))
    throw new Error('the service dropped')
  }, finalOf)
  assert.equal(started.kind, 'stream')
  if (started.kind !== 'stream') return
  assert.deepEqual(await lines(started.stream), [{ type: 'sentence', text: 'One sentence.' }, { type: 'error', status: 503, code: 'LLM_UNAVAILABLE' }])
})

test('the first sentence lets the run finish after the browser leaves, so what was shown is still recorded', async () => {
  const browser = new AbortController()
  const request = new Request('http://localhost/x', { signal: browser.signal })
  let call: AbortSignal | undefined
  let finished = false
  await withClientSignal(async (_request: Request) => {
    const started = await streamAfterFirstSentence(async (onSentence) => {
      call = callSignal(60_000) // the call into the AI service, made before any sentence
      onSentence('One sentence.')
      await new Promise((resolve) => setTimeout(resolve, 10))
      finished = !call.aborted
      return 'recorded'
    }, finalOf)
    assert.equal(started.kind, 'stream')
    browser.abort() // the student navigates away with the first sentence on screen
    if (started.kind === 'stream') await started.stream.cancel()
  })(request)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(finished, true)
})
