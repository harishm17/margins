const isFence = (line: string) => /^\s*(```|~~~)/.test(line)
const HEADING = /^(#{1,6})(\s+\S.*)$/

/** Calls `change` for every heading line outside a code fence; other lines, and `#` lines that are no heading, are kept. */
function mapHeadings(markdown: string, change: (level: number) => number): string {
  let fenced = false
  return markdown
    .split('\n')
    .map((line) => {
      if (isFence(line)) {
        fenced = !fenced
        return line
      }
      const heading = fenced ? null : HEADING.exec(line)
      return heading ? '#'.repeat(change(heading[1].length)) + heading[2] : line
    })
    .join('\n')
}

/**
 * A chunk's text is markdown with the file's own headings, and a file can start anywhere and skip levels. In the reader
 * they sit under the file's name (an h2), so the highest heading of a passage becomes an h3 and no heading is more than
 * one level below the one before it: the page's outline stays in order.
 */
export function nestHeadings(markdown: string): string {
  let top = 6
  mapHeadings(markdown, (level) => {
    top = Math.min(top, level)
    return level
  })
  let previous = 2
  return mapHeadings(markdown, (level) => {
    previous = Math.min(6, previous + 1, level - top + 3)
    return previous
  })
}
