// ai-service/app/services/content_generator/refill.py has the same patterns: change both together. Both test suites read
// ai-service/tests/fixtures/question_pairs.json.

// A longer text is compared as written, so that the patterns only ever run on a short one. Real questions are under 1,000.
const LONGEST_READ = 5_000
// Every line end becomes "\n" first: Python and JavaScript disagree on which characters end a line or are spaces.
const LINE_END = /\r\n?|[\x1c-\x1f\x85\u2028\u2029]/g
const BYTE_ORDER_MARK = /\ufeff/g
// The spans the web app sets apart. Kept as written: fenced code (to its closing fence, or to the end), inline code, and an
// escaped or leftover mark, which opens nothing. The third group is maths, by remark-math's rules: $ or $$ up to the next
// run of the same length, with no blank line inside. A $ before a digit is money (math-text.ts) unless the span is tight
// and on one line. \( and \[ are not maths there: a student reads them as text.
const SPAN =
  /^[ \t]*(`{3,}|~{3,})[^\n`]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(`+)(?!`)[\s\S]+?(?<!`)\2(?!`)|(\$\$(?!\$)(?:[^$\n]|\$(?!\$)|\n(?![ \t]*\n))+\$\$(?!\$)|\$(?=[0-9])(?:\\.|[^$\n\\])+(?<!\s)\$(?![$0-9])|\$(?![0-9]|[ \t\n]*\$)(?:\\[^\n]|[^$\n\\]|\\?\n(?![ \t]*\n))+\$(?![$0-9]))|\\[\\$`]|`+|\$+/gmu
// What KaTeX reads as one piece: \verb and a comment, both kept as written; the start of words, \text{; the space that
// ends a command before a letter (\sin x) or a row before a bracket (\\ [1]); a forced space or another escape; a brace;
// and plain spacing, which is a space, a tab or a line end and nothing else.
const MATHS_PIECE =
  /(\\verb\*([\s\S]).*?\2|\\verb([^*A-Za-z]).*?\3|%[^\n]*\n?)|(\\(?:text(?:rm|sf|tt|normal|bf|md|it|up)?|emph|[fhm]box|tag\*?))[ \t\n]*\{|(\\[A-Za-z]+[ \t\n]+(?=[A-Za-z])|\\\\[ \t\n]+(?=\[)|\\(?:[ \t\n]+|[\s\S]))|[{}]|[ \t\n]+/gu

const evenSpacing = (text: string) => text.replace(/\s+/g, ' ')

/** The maths without the spacing LaTeX ignores. Words inside it, such as \text{if on}, keep theirs. */
function mathsAsSeen(maths: string): string {
  let depth = 0 // How many braces deep in words. 0 is maths.
  return maths.replace(MATHS_PIECE, (piece: string, ...groups: (string | undefined)[]) => {
    const [written, , , words, spaced] = groups
    if (written) return written
    if (spaced) return spaced.replace(/[ \t\n]+/g, ' ')
    if (words) {
      depth += 1
      return `${words}{`
    }
    if (piece === '{' || piece === '}') {
      if (depth) depth += piece === '{' ? 1 : -1
      return piece
    }
    return depth ? ' ' : ''
  })
}

/**
 * A question's text for telling whether two are the same one. Case counts everywhere (`X` and `x` are two names) and code
 * is compared as written (indentation is part of Python). Spacing in prose is evened out, and spacing in maths counts
 * only where a student sees it.
 */
export function questionKey(question: Record<string, unknown>): string {
  const raw = typeof question.question_text === 'string' ? question.question_text : ''
  // Counted in characters, as Python counts them.
  if (Array.from(raw).length > LONGEST_READ) return raw
  const text = raw.replace(LINE_END, '\n').replace(BYTE_ORDER_MARK, '')
  let key = ''
  let end = 0
  for (const span of text.matchAll(SPAN)) {
    key += evenSpacing(text.slice(end, span.index)) + (span[3] ? mathsAsSeen(span[0]) : span[0])
    end = span.index + span[0].length
  }
  return (key + evenSpacing(text.slice(end))).trim()
}
