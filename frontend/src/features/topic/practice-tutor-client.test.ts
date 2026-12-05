import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readPracticeStream } from './practice-tutor-client'

const body = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })

test('sentences reach the page in order, even when a line is split across chunks, and the final body settles the turn', async () => {
  const seen: string[] = []
  const line = (event: object) => JSON.stringify(event) + '\n'
  const end = await readPracticeStream(
    body(line({ type: 'sentence', text: 'First.' }), '{"type":"sentence","te', 'xt":"Second."}\n', line({ type: 'done', body: { state: { rung: 1 }, reply: { text: 'First. Second.' } } })),
    (text) => seen.push(text)
  )
  assert.deepEqual(seen, ['First.', 'Second.'])
  assert.equal(end.kind, 'done')
})

test('an error event names its status and code; a stream that just stops is a cut one, never a whole reply', async () => {
  const error = await readPracticeStream(body('{"type":"sentence","text":"A."}\n{"type":"error","status":503,"code":"LLM_UNAVAILABLE"}\n'), () => undefined)
  assert.deepEqual(error, { kind: 'error', status: 503, code: 'LLM_UNAVAILABLE' })
  const cut = await readPracticeStream(body('{"type":"sentence","text":"A."}\n'), () => undefined)
  assert.deepEqual(cut, { kind: 'cut' })
})
