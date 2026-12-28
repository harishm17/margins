import { codeRuns } from '@/lib/markdown/code-fences'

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

/** A line break written out as `\n`. The backslash is not the second of a pair: `\\n` is an escaped backslash, then "n". */
const WRITTEN_BREAK = /\\n(?<=(?<!\\)(?:\\\\)*\\n)/g
/** An escaped line break inside maths: not a command that starts with "n". */
const BREAK = String.raw`\\n(?!${AFTER_N})`
/** A character of maths, or a backslash with the character after it. */
const MATHS = String.raw`(?:\\[\s\S]|[^$\\])`

/**
 * The pieces of a text on one line outside its code blocks, whichever starts first: a code span, `$$` maths, `$` maths, an
 * escaped or leftover mark, an escaped line break. `$` maths has no blank line in it. A `$` before a digit is money
 * (math-text.ts) unless it closes on the same line, right after a character that is not a space.
 */
const PIECE = new RegExp(
  [
    '(?<ticks>`+)(?!`)[\\s\\S]+?(?<!`)\\k<ticks>(?!`)',
    String.raw`\$\$(?<display>(?:${MATHS}|\$(?!\$))+)\$\$`,
    String.raw`(?<inline>\$(?![$\d])(?:(?!\\n${BREAK})${MATHS})+\$(?!\d)|\$(?=\d)(?:(?!${BREAK})${MATHS})*(?:\\[^n]|[^$\\\s])\$(?!\d))`,
    '`+|\\$+|\\\\[\\\\$`]|\\\\n',
  ].join('|'),
  'g'
)

/**
 * What decides the line breaks of maths: where an environment starts and ends, where a row does, and each `\n`. One that also
 * spells a command is `unsure` before a single letter, and before any word when it is the first thing in the maths.
 */
const MATHS_STEP = new RegExp(
  [
    String.raw`(?<begin>\\begin\{[^{}]*\}(?:\[[^[\]]*\]|\{[^{}]*\})*)`,
    String.raw`(?<end>\\end\{)`,
    String.raw`(?<row>\\\\\*?(?:\[-?[\d.]+ ?[a-z]{2}\])?|\\hline(?![A-Za-z]))`,
    `(?<lineEnd>${BREAK})`,
    String.raw`(?<unsure>\\n)(?:(?=[eiu](?![A-Za-z]))|(?<=^\s*\\n))`,
    String.raw`\\[\s\S]`,
  ].join('|'),
  'g'
)

const SPACES = /[ \t]*/y

/**
 * Maths with its line breaks made real. `\n` before letters that spell a command (`\nabla`) is that command. Only `\nu`,
 * `\ne` and `\ni` can also be a line break and a variable. They are read that way at the start of a row of something written
 * one row per line: a `$$` block that closes on a line of its own, or an environment with a line break in it that cannot be a
 * command. `$$\nu = 1\n$$` is about u, and `$$\nu = 1$$` about the Greek letter. Such a `$$` block also opened on a line of its
 * own, so its first `\n` is a line break whatever word follows (`$$\nmid = 1\n$$`). After a space only a row of an environment
 * counts (`\\ \nu`): a `$$` block may hold two rows on one line, and the first row can stand on the line of its `\begin{...}`.
 */
function breakMaths(maths: string): string {
  const block = { byLine: false }
  const open = [block]
  const out: string[] = []
  const unsure: { at: number; inside: { byLine: boolean } }[] = []
  let rowStart = maths.search(/\S/)
  let spaced = false
  let done = 0
  let lastBreak = -1
  for (const step of maths.matchAll(MATHS_STEP)) {
    const { begin, end, row, lineEnd } = step.groups!
    const after = step.index + step[0].length
    if (begin) open.push({ byLine: false })
    if (end && open.length > 1) open.pop()
    if (begin || row) {
      SPACES.lastIndex = after
      rowStart = after + (row ? SPACES.exec(maths)![0].length : 0)
      spaced = rowStart > after
    }
    if (lineEnd) {
      open[open.length - 1].byLine = true
      lastBreak = after
    }
    const atRowStart = step.groups!.unsure !== undefined && step.index === rowStart && !(spaced && open.length === 1)
    if (!lineEnd && !atRowStart) continue
    out.push(maths.slice(done, step.index), '\n')
    if (atRowStart) unsure.push({ at: out.length - 1, inside: open[open.length - 1] })
    done = after
  }
  block.byLine = lastBreak >= 0 && maths.slice(lastBreak).trim() === '' // never for maths in a sentence, which ends with its $
  for (const { at, inside } of unsure) if (!inside.byLine) out[at] = '\\n'
  return out.join('') + maths.slice(done)
}

const breakProse = (text: string): string =>
  text.replace(PIECE, (found, ...rest) => {
    const { ticks, display, inline } = rest[rest.length - 1] as { ticks?: string; display?: string; inline?: string }
    if (display !== undefined) return `$$${breakMaths(display)}$$`
    if (inline !== undefined) return breakMaths(inline)
    // Three backticks in the middle of a line were meant as a code block.
    if (ticks !== undefined) return ticks.length < 3 ? found : found.replace(WRITTEN_BREAK, '\n')
    return found === '\\n' ? '\n' : found
  })

/**
 * Makes the escaped line breaks of a one-line text real. What `\n` means depends on where it stands: a line break in prose
 * and in a code block, code in a code span, and in maths a break or the start of a command (`\neq`).
 */
const breakLines = (text: string): string =>
  codeRuns(text.split(WRITTEN_BREAK))
    .map(({ code, lines }) => (code ? lines.join('\n') : breakProse(lines.join('\\n'))))
    .join('\n')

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
