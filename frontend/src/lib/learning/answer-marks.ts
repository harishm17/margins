/**
 * Where the grader's quotes sit in what the student wrote, so the answer can be shown once with its marks on it.
 * The student's words are never edited: a mark is only drawn on a run of the text that is exactly the quote. One quote
 * that is not in the text, or two that share letters and are not the same mark, and there are no marks at all (null):
 * a mark on the wrong words would be worse than none, and the notes beside the answer still quote them.
 */

export type AnswerMark = 'right' | 'wrong'
export type AnswerRun = { text: string; mark: AnswerMark | null }

export function markAnswer(answer: string, quotes: { quote: string; mark: AnswerMark }[]): AnswerRun[] | null {
  const spans: { start: number; end: number; mark: AnswerMark }[] = []
  for (const { quote, mark } of quotes) {
    if (!quote) continue
    const start = answer.indexOf(quote)
    if (start < 0) return null
    const end = start + quote.length
    if (spans.some((span) => span.start === start && span.end === end && span.mark === mark)) continue
    if (spans.some((span) => start < span.end && span.start < end)) return null
    spans.push({ start, end, mark })
  }
  spans.sort((a, b) => a.start - b.start)
  const runs: AnswerRun[] = []
  let at = 0
  for (const span of spans) {
    if (span.start > at) runs.push({ text: answer.slice(at, span.start), mark: null })
    runs.push({ text: answer.slice(span.start, span.end), mark: span.mark })
    at = span.end
  }
  if (at < answer.length) runs.push({ text: answer.slice(at), mark: null })
  return runs
}
