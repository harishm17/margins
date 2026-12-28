// A fence can be the first thing in a list item ("1. ```python").
const FENCE = /^(?:[ \t]|(?:[-*+]|[0-9]{1,3}[.)])[ \t])*(`{3,}(?=[^`]*$)|~{3,})/
const CLOSING = /^[ \t]*(`{3,}|~{3,})[ \t\r\n]*$/

/**
 * Tells, line by line from the top, whether a line is part of a code block, its fences included. A block ends at a fence of
 * the same character that is at least as long as the one that opened it, so a longer fence can hold a shorter one.
 * ai-service/app/services/document_processor/markdown_lines.py has the same patterns: change both together.
 */
export function codeLines(): (line: string) => boolean {
  let open = ''
  return (line) => {
    if (!open) {
      open = FENCE.exec(line)?.[1] ?? ''
      return open !== ''
    }
    if (CLOSING.exec(line)?.[1].startsWith(open)) open = ''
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
