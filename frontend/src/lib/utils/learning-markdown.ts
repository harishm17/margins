/**
 * Lightweight markdown normalizer for LLM-generated learning content.
 *
 * The LLM prompts now explicitly require proper markdown (fenced code blocks,
 * line breaks, paragraphs).  This formatter is a safety net that:
 *  1. Converts escaped `\n` literals to real newlines
 *  2. Adds paragraph breaks to long, dense prose that lacks them
 *
 * It intentionally does NOT try to detect code heuristically — that was
 * fragile, C-specific, and caused false positives (prose rendered as code).
 */

const MARKDOWN_BLOCK_RE =
  /```|^\s*[-*+]\s+|^\s*\d+\.\s+|^\s*>\s+|^\s*#{1,6}\s+|^\s*\|.+\|\s*$/m

/** The LaTeX commands KaTeX knows that start with "n". */
const LATEX_N_COMMANDS =
  'nabla natnums natural ncong ne nearrow neg negmedspace negthickspace negthinspace neq newcommand newline nexists ngeq ngeqq ' +
  'ngeqslant ngtr ni nleftarrow nLeftarrow nleftrightarrow nLeftrightarrow nleq nleqq nleqslant nless nmid nobreak nobreakspace ' +
  'noexpand nolimits nonumber normalsize not notag notin notni nparallel nprec npreceq nrightarrow nRightarrow nshortmid ' +
  'nshortparallel nsim nsubseteq nsubseteqq nsucc nsucceq nsupseteq nsupseteqq ntriangleleft ntrianglelefteq ntriangleright ' +
  'ntrianglerighteq nu nvdash nvDash nVdash nVDash nwarrow'

const AFTER_N = `(?:${LATEX_N_COMMANDS.split(' ')
  .map((name) => name.slice(1))
  .join('|')})(?![A-Za-z])`

/** An escaped line break inside maths: not a command that starts with "n". */
const BREAK = String.raw`\\n(?!${AFTER_N})`
/** A character of maths, or a backslash with the character after it. */
const MATHS = String.raw`(?:\\[\s\S]|[^$\\])`

/**
 * The pieces of a text on one line, whichever starts first: a code block, a code span, `$$` maths, `$` maths, an escaped or
 * leftover mark, an escaped line break. `$` maths has no blank line in it. A `$` before a digit is money (math-text.ts)
 * unless it closes on the same line, right after a character that is not a space.
 */
const PIECE = new RegExp(
  [
    '```[\\s\\S]*?(?:```|$)',
    '`[^`]+`',
    String.raw`\$\$(?<display>(?:${MATHS}|\$(?!\$))+)\$\$`,
    String.raw`(?<inline>\$(?![$\d])(?:(?!\\n${BREAK})${MATHS})+\$(?!\d)|\$(?=\d)(?:(?!${BREAK})${MATHS})*(?:\\[^n]|[^$\\\s])\$(?!\d))`,
    String.raw`\$+|\\[\\$]|\\n`,
  ].join('|'),
  'g'
)

const MATHS_BREAK = new RegExp(String.raw`\\\\|${BREAK}`, 'g')
const breakMaths = (maths: string) => maths.replace(MATHS_BREAK, (found) => (found === '\\n' ? '\n' : found))

/**
 * Makes the escaped line breaks of a one-line text real. What `\n` means depends on where it stands: a line break in prose
 * and in a code block, code in a code span, and in maths a break or the start of a command (`\neq`). A `$$` block that
 * closes on a line of its own opened on one too, so there the first `\n` is a break whatever follows it: `$$\nu = 1\n$$` is
 * about u, and `$$\nu = 1$$` about the Greek letter.
 */
const breakLines = (text: string): string =>
  text.replace(PIECE, (found, ...rest) => {
    const { display, inline } = rest[rest.length - 1] as { display?: string; inline?: string }
    if (display !== undefined) {
      const block = /^\s*\\n([\s\S]*\\n\s*)$/.exec(display)
      return block ? `$$\n${breakMaths(block[1])}$$` : `$$${breakMaths(display)}$$`
    }
    if (inline !== undefined) return breakMaths(inline)
    if (found.startsWith('```')) return found.replace(/\\n/g, '\n')
    return found === '\\n' ? '\n' : found
  })

const toText = (value: unknown): string => {
  if (value == null) return ''
  return String(value)
}

const normalizeRaw = (value: unknown): string => {
  let text = toText(value).replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  // Some generations return escaped newlines as literal "\n".
  if (!text.includes('\n') && text.includes('\\n')) text = breakLines(text)

  return text.trim()
}

const addParagraphBreaks = (text: string): string => {
  if (MARKDOWN_BLOCK_RE.test(text)) return text
  if (text.includes('\n\n')) return text
  if (text.length < 220) return text
  return text.replace(/([.?!])\s+(?=[A-Z0-9])/g, '$1\n\n')
}

export function formatLearningMarkdown(value: unknown): string {
  const text = normalizeRaw(value)
  if (!text) return ''

  return addParagraphBreaks(text)
}
