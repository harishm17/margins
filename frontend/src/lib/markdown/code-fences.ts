/** What can stand before a block that opens on its line: spaces, and the markers of list items ("1. ```python"). */
export const BLOCK_PREFIX = String.raw`(?:[ \t]|(?:[-*+]|[0-9]{1,3}[.)])[ \t])*`
const OPENING = new RegExp('^(' + BLOCK_PREFIX + ')(`{3,}(?=[^`]*$)|~{3,})')
const CLOSING = /^[ \t]*(`{3,}|~{3,})[ \t\r\n]*$/

/** The mark that opened a block, and the column it stands at when that is on the line of a list item (0 elsewhere). */
export type OpenBlock = { mark: string; column: number }

/** The block whose opening mark is the second group of `match`, after its prefix. */
export const openBlock = (match: RegExpExecArray | null): OpenBlock | null =>
  match && { mark: match[2], column: /[^ \t]/.test(match[1]) ? match[1].length : 0 }

export const openingFence = (line: string) => openBlock(OPENING.exec(line))
export const closesFence = (line: string, { mark }: OpenBlock) => CLOSING.exec(line)?.[1].startsWith(mark) ?? false

export const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length
/** A block on the line of a list item ends with the item: before the first line of text that is not indented into it. */
export const leavesItem = (line: string, { column }: OpenBlock) => /[^ \t\r\n]/.test(line) && indentOf(line) < column

/**
 * Tells, line by line from the top, whether a line is part of a code block, its fences included. A block ends at a fence of
 * the same character that is at least as long as the one that opened it, so a longer fence can hold a shorter one, or where
 * its list item ends. ai-service/app/services/document_processor/markdown_lines.py has the same rule: change both together.
 */
export function codeLines(): (line: string) => boolean {
  let open: OpenBlock | null = null
  return (line) => {
    if (open && leavesItem(line, open)) open = null
    if (!open) {
      open = openingFence(line)
      return open !== null
    }
    if (closesFence(line, open)) open = null
    return true
  }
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
