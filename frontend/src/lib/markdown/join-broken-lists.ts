/**
 * Joins a numbered list that a block written at the start of the line broke in two.
 *
 * Model-written steps often put a code or maths block under an item without indenting it. In markdown that block ends the
 * list, and the next item ("3. ...") cannot start a list straight after a paragraph line (only a list starting at 1 may), so
 * it runs into that paragraph as plain text (finding 93). When the item after the break goes on with the numbering, the
 * author meant one list: everything between the two items is moved into the earlier item, its own indentation kept.
 * Anything else is left as written: a break the numbering does not go on from, a heading or another list at the margin first.
 */

const ORDERED_ITEM = /^(\d{1,9})([.)])( +)\S/
const MARGIN_BLOCK = /^(#{1,6}\s|[-*+]\s|>|\d{1,9}[.)]\s)/
const FENCE = /^ {0,3}(`{3,}|~{3,}|\$\$)/

const indentOf = (line: string) => line.length - line.trimStart().length

export function joinBrokenLists(text: string): string {
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  let item: { number: number; delimiter: string; contentIndent: number } | null = null
  let segmentStart = -1
  let fence: string | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const opener = FENCE.exec(line)?.[1]
    if (fence !== null) {
      // Inside a block: only its own closing fence ends it.
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) fence = null
      continue
    }

    const marker = indentOf(line) === 0 ? ORDERED_ITEM.exec(line) : null
    if (marker) {
      const number = Number(marker[1])
      if (item && marker[2] === item.delimiter && number === item.number + 1 && segmentStart >= 0) {
        indentSegment(lines, segmentStart, i, item.contentIndent)
      }
      item = { number, delimiter: marker[2], contentIndent: marker[1].length + 1 + marker[3].length }
      segmentStart = i + 1
      continue
    }

    if (opener) {
      fence = opener
      continue
    }
    if (item && line.trim() !== '' && indentOf(line) === 0 && MARGIN_BLOCK.test(line)) {
      // A heading, a quote or another list at the margin: the numbered list really ended.
      item = null
      segmentStart = -1
    }
  }
  return lines.join('\n')
}

/**
 * Moves lines [start, end) into the item above them. A line left of the item's text moves right by the item's indent; a
 * block that starts left of it moves whole, its inner lines by the same amount, so code and maths keep their own layout.
 * Lines already inside the item stay where they are.
 */
function indentSegment(lines: string[], start: number, end: number, contentIndent: number) {
  const pad = ' '.repeat(contentIndent)
  let fence: { mark: string; moved: boolean } | null = null
  for (let i = start; i < end; i++) {
    const line = lines[i]
    const opener = FENCE.exec(line)?.[1]
    if (fence) {
      if (fence.moved && line.trim() !== '') lines[i] = pad + line
      if (opener && opener[0] === fence.mark[0] && opener.length >= fence.mark.length && line.trim() === opener) fence = null
      continue
    }
    const moved = line.trim() !== '' && indentOf(line) < contentIndent
    if (moved) lines[i] = pad + line
    if (opener) fence = { mark: opener, moved }
  }
}
