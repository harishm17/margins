/** Reads the practice tutor's NDJSON answer in the browser. No React here. */
import { createLineSplitter } from '@/lib/chat/events'
import type { PracticeTutorResponse } from '@/lib/tutor/practice-api'

/** How a streamed answer ended: its final body, the failure the server named, or a connection that dropped before either. */
export type StreamEnd = { kind: 'done'; body: PracticeTutorResponse } | { kind: 'error'; status: number; code: string | null } | { kind: 'cut' }

/** Each `sentence` goes to `onSentence` as its line arrives; the final event (or the lack of one) is the result. */
export async function readPracticeStream(body: ReadableStream<Uint8Array>, onSentence: (text: string) => void): Promise<StreamEnd> {
  const reader = body.getReader()
  const splitter = createLineSplitter()
  let end: StreamEnd | null = null
  const handle = (lines: string[]) => {
    for (const line of lines) {
      let event: { type?: unknown; text?: unknown; body?: unknown; status?: unknown; code?: unknown }
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type === 'sentence' && typeof event.text === 'string') onSentence(event.text)
      else if (event.type === 'done' && event.body && typeof event.body === 'object') end = { kind: 'done', body: event.body as PracticeTutorResponse }
      else if (event.type === 'error') end = { kind: 'error', status: typeof event.status === 'number' ? event.status : 503, code: typeof event.code === 'string' ? event.code : null }
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      handle(splitter.push(value))
    }
    handle(splitter.flush())
  } catch {
    return { kind: 'cut' }
  }
  return end ?? { kind: 'cut' }
}
