import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestPracticeTutor, TutorUnavailableError, type PracticeTutorRequest } from './tutor'

const request = {} as PracticeTutorRequest
const reply = { reply: 'A. B.', rung_used: 1, mistake: { located: true, where: 'step 2', kind: 'execution' }, reveals_answer: false, leaked: false, from_authored_hint: false }
const stream = (events: object[]) =>
  new Response(events.map((event) => JSON.stringify(event) + '\n').join(''), { headers: { 'content-type': 'application/x-ndjson' } })

async function withFetch<T>(response: Response, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async () => response) as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

test('the tutor reply is read sentence by sentence, after the start event, then as the final reply with its fields', async () => {
  const seen: string[] = []
  let rungIfCut: number | null = null
  const answer = await withFetch(
    stream([{ type: 'start', rung_if_cut: 3 }, { type: 'sentence', text: 'A.' }, { type: 'sentence', text: 'B.' }, { type: 'done', reply }]),
    () =>
      requestPracticeTutor(
        request,
        (text) => seen.push(text),
        (rung) => (rungIfCut = rung)
      )
  )
  assert.deepEqual(seen, ['A.', 'B.'])
  assert.equal(rungIfCut, 3)
  assert.equal(answer.rung_used, 1)
})

test('an error event or a stream that ends without the final reply is an unavailable tutor', async () => {
  await assert.rejects(
    withFetch(stream([{ type: 'sentence', text: 'A.' }, { type: 'error', code: 'LLM_UNAVAILABLE' }]), () => requestPracticeTutor(request)),
    (error: unknown) => error instanceof TutorUnavailableError && error.code === 'LLM_UNAVAILABLE'
  )
  await assert.rejects(withFetch(stream([{ type: 'sentence', text: 'A.' }]), () => requestPracticeTutor(request)), TutorUnavailableError)
})
