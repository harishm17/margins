// Fenced code (to its closing fence, or to the end), inline code and maths, where spacing can carry meaning.
// ai-service/app/services/content_generator/refill.py has the same pattern: change both together.
const VERBATIM =
  /^[ \t]*(`{3,}|~{3,})[^\n`]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\2(?!`)|\$\$[\s\S]+?\$\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]|(?<!\\)\$(?!\s)(?:\\.|[^$\n\\])+?(?<!\s)\$(?!\d)/gm

/**
 * A question's text for telling whether two are the same one. Only spacing in prose is evened out: case counts everywhere
 * (`X` and `x` are two names), and code and maths are compared as written (indentation is part of Python).
 */
export function questionKey(question: Record<string, unknown>): string {
  const text = typeof question.question_text === 'string' ? question.question_text : ''
  let key = ''
  let end = 0
  for (const span of text.matchAll(VERBATIM)) {
    key += text.slice(end, span.index).replace(/\s+/g, ' ') + span[0]
    end = span.index + span[0].length
  }
  return (key + text.slice(end).replace(/\s+/g, ' ')).trim()
}
