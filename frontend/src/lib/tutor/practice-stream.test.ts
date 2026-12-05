import { test } from 'node:test'
import assert from 'node:assert/strict'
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
