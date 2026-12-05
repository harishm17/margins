/**
 * The practice tutor's reply as the browser receives it: the first sentence is the point where the answer stops being one JSON
 * body and becomes a stream.
 *
 * `streamAfterFirstSentence` starts the work and waits for whichever comes first. When the work ends with no sentence sent (a
 * refused request, a stale step, a failed call, a hint with no model) the caller answers with the plain response it always
 * did, status code and all. When a sentence comes first the status line is already 200, so the rest is newline-delimited
 * events: `sentence` for each one as it arrives, then one final event that the caller makes from how the work ended.
 */

import { finishAfterClientLeaves } from '@/lib/ai-service/client-signal'

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

export type SentenceEvent = { type: 'sentence'; text: string }

export type StreamStart<T> = { kind: 'settled'; settled: Settled<T> } | { kind: 'stream'; stream: ReadableStream<Uint8Array> }

export async function streamAfterFirstSentence<T>(
  run: (onSentence: (text: string) => void) => Promise<T>,
  /** The last event of a stream, made from how the work ended. It must not throw. */
  finalEvent: (settled: Settled<T>) => Promise<Record<string, unknown>>
): Promise<StreamStart<T>> {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let gone = false
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      gone = true
    },
  })
  const send = (event: Record<string, unknown>) => {
    if (gone) return
    try {
      controller?.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
    } catch {
      gone = true
    }
  }

  const buffered: string[] = []
  let streaming = false
  let firstSentence: () => void = () => undefined
  const sentenceSent = new Promise<'sentence'>((resolve) => {
    firstSentence = () => resolve('sentence')
  })
  const onSentence = (text: string) => {
    // The student has now been shown tutor text, so the run is finished and recorded even if they leave (client-signal.ts).
    finishAfterClientLeaves()
    if (streaming) return send({ type: 'sentence', text } satisfies SentenceEvent)
    buffered.push(text)
    firstSentence()
  }

  const ended: Promise<Settled<T>> = run(onSentence).then(
    (value) => ({ ok: true, value }) as const,
    (error) => ({ ok: false, error }) as const
  )
  const first = await Promise.race([sentenceSent, ended.then(() => 'ended' as const)])
  if (first === 'ended' && buffered.length === 0) return { kind: 'settled', settled: await ended }

  streaming = true
  for (const text of buffered) send({ type: 'sentence', text } satisfies SentenceEvent)
  void ended.then(async (settled) => {
    send(await finalEvent(settled))
    try {
      controller?.close()
    } catch {
      // The browser left; nothing is waiting for the end.
    }
  })
  return { kind: 'stream', stream }
}
