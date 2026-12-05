/** Reads the practice tutor's NDJSON answer in the browser. No React here. */
import { readNdjson } from '@/lib/chat/events'
import type { PracticeTutorResponse } from '@/lib/tutor/practice-api'

/** How a streamed answer ended: its final body, the failure the server named, or a connection that dropped before either. */
export type StreamEnd = { kind: 'done'; body: PracticeTutorResponse } | { kind: 'error'; status: number; code: string | null } | { kind: 'cut' }

type StreamEvent = { type: 'sentence'; text: string } | { type: 'end'; end: StreamEnd }

function parseStreamEvent(line: string): StreamEvent | null {
  let event: { type?: unknown; text?: unknown; body?: unknown; status?: unknown; code?: unknown }
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (event.type === 'sentence' && typeof event.text === 'string') return { type: 'sentence', text: event.text }
  if (event.type === 'done' && event.body && typeof event.body === 'object') return { type: 'end', end: { kind: 'done', body: event.body as PracticeTutorResponse } }
  if (event.type === 'error') return { type: 'end', end: { kind: 'error', status: typeof event.status === 'number' ? event.status : 503, code: typeof event.code === 'string' ? event.code : null } }
  return null
}

/** Each `sentence` goes to `onSentence` as its line arrives; the final event (or the lack of one) is the result. */
export async function readPracticeStream(body: ReadableStream<Uint8Array>, onSentence: (text: string) => void): Promise<StreamEnd> {
  let end: StreamEnd | null = null
  try {
    for await (const event of readNdjson(body, parseStreamEvent)) {
      if (event.type === 'sentence') onSentence(event.text)
      else end = event.end
    }
  } catch {
    return { kind: 'cut' }
  }
  return end ?? { kind: 'cut' }
}
