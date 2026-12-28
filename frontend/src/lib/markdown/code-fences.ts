// What can stand before a block that opens on its line: spaces, and the markers of list items ("1. ```python").
const PREFIX = String.raw`^((?:[ \t]|(?:[-*+]|[0-9]{1,3}[.)])[ \t])*)`
const FENCE = '`{3,}(?=[^`]*$)|~{3,}'
const OPENING = new RegExp(`${PREFIX}(${FENCE})`)
/** Also a `$$` line. One that holds a second `$$` (`$$x^2$$`, `$$a$$ so`) closes itself: it opens nothing. */
const OPENING_OR_DISPLAY = new RegExp(String.raw`${PREFIX}(${FENCE}|\$\$(?![^\n]*\$\$))`)
const CLOSING = /^[ \t]*(`{3,}|~{3,}|\$\$)[ \t\r\n]*$/

/** A code or `$$` block. `column` is where its opening mark stands when that is on the line of a list item, 0 elsewhere. */
export type Block = { mark: string; column: number; closed: boolean }

/** The block that opens on this line, when no other is open. */
export function blockOpening(line: string, display = false): Block | null {
  const found = (display ? OPENING_OR_DISPLAY : OPENING).exec(line)
  return found && { mark: found[2], column: /[^ \t]/.test(found[1]) ? found[1].length : 0, closed: false }
}

export const closesBlock = (line: string, { mark }: Block) => CLOSING.exec(line)?.[1].startsWith(mark) ?? false

export const isBlank = (line: string) => !/[^ \t\r\n]/.test(line)
export const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length

/**
 * Tells, line by line from the top, which code block a line is part of, its fences included, and whether it opens the block.
 * With `display`, `$$` blocks too. A block ends at a fence of the same character that is at least as long as the one that
 * opened it, so a longer fence can hold a shorter one. A block that opens on the line of a list item also ends with the item:
 * before the first line of text that is not indented into it.
 * ai-service/app/services/document_processor/markdown_lines.py has the same rule: change both together.
 */
export function blockReader(display = false): (line: string) => { block: Block; opens: boolean } | null {
  let open: Block | null = null
  return (line) => {
    if (open && !isBlank(line) && indentOf(line) < open.column) open = null
    if (!open) {
      open = blockOpening(line, display)
      return open && { block: open, opens: true }
    }
    const block = open
    if (closesBlock(line, block)) {
      block.closed = true
      open = null
    }
    return { block, opens: false }
  }
}

/** Tells, line by line from the top, whether a line is part of a code block. */
export function codeLines(): (line: string) => boolean {
  const read = blockReader()
  return (line) => read(line) !== null
}

/** The lines in runs, each all code or all outside code. */
export function codeRuns(lines: string[]): { code: boolean; lines: string[] }[] {
  const isCode = codeLines()
  const runs: { code: boolean; lines: string[] }[] = []
  for (const line of lines) {
    const code = isCode(line)
    if (runs.at(-1)?.code !== code) runs.push({ code, lines: [] })
    runs[runs.length - 1].lines.push(line)
  }
  return runs
}

/** The text with `change` made to what is outside its code blocks; the blocks stay byte for byte. */
export function outsideCode(text: string, change: (text: string) => string): string {
  return codeRuns(text.split('\n'))
    .map(({ code, lines }) => (code ? lines.join('\n') : change(lines.join('\n'))))
    .join('\n')
}
