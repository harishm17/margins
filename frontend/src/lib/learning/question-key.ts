// ai-service/app/services/content_generator/refill.py has the same patterns: change both together. Both test suites read
// ai-service/tests/fixtures/question_pairs.json.

// Every line end becomes "\n" first: Python and JavaScript disagree on which characters end a line or are spaces.
const LINE_END = /\r\n?|[\x1c-\x1f\x85\u2028\u2029]/g
const BYTE_ORDER_MARK = /\ufeff/g
// Fenced code (to its closing fence, or to the end) and inline code, each with a group, then maths, without one.
const CODE_OR_MATHS =
  /^[ \t]*(`{3,}|~{3,})[^\n`]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\2(?!`)|\$\$[\s\S]+?\$\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]|(?<!\\)\$(?!\s)(?:\\.|[^$\n\\])+?(?<!\s)\$(?![0-9])/gm
// Spacing in maths, which LaTeX ignores, after the three places where it does not: words in \text{}, the space that ends
// a command before a letter (\sin x), and a forced space (a backslash and a space).
const MATHS_SPACE = /\\(?:text[a-z]*|[mh]box)\s*\{[^{}]*\}|\\[A-Za-z]+\s+(?=[A-Za-z])|\\[\s\S]|\s+/g

const evenSpacing = (text: string) => text.replace(/\s+/g, ' ')
const mathsAsSeen = (maths: string) => maths.replace(MATHS_SPACE, (part) => (part.startsWith('\\') ? evenSpacing(part) : ''))

/**
 * A question's text for telling whether two are the same one. Case counts everywhere (`X` and `x` are two names) and code
 * is compared as written (indentation is part of Python). Spacing in prose is evened out, and spacing in maths counts
 * only where a student sees it.
 */
export function questionKey(question: Record<string, unknown>): string {
  const raw = typeof question.question_text === 'string' ? question.question_text : ''
  const text = raw.replace(LINE_END, '\n').replace(BYTE_ORDER_MARK, '')
  let key = ''
  let end = 0
  for (const span of text.matchAll(CODE_OR_MATHS)) {
    const isCode = span[1] || span[2]
    key += evenSpacing(text.slice(end, span.index)) + (isCode ? span[0] : mathsAsSeen(span[0]))
    end = span.index + span[0].length
  }
  return (key + evenSpacing(text.slice(end))).trim()
}
