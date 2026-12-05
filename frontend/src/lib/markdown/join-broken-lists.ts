/**
 * Joins a numbered list that a block written at the start of the line broke in two.
 *
 * Model-written steps often put a code or maths block under an item without indenting it. In markdown that block ends the
 * list, and the next item ("3. ...") cannot start a list straight after a paragraph line (only a list starting at 1 may), so
 * it runs into that paragraph as plain text (finding 93). That is the only case joined: the next item goes on with the
 * numbering, the gap between the two items holds a block at the margin, and the line just before the next item is a
 * paragraph line or the end of that block. Everything between the two items is then moved into the earlier item, its own indentation kept.
 * Anything else already renders as written and is left alone: a blank line before the item (a list may start after
 * one), a divider or setext underline before it, a break the numbering does not go on
 * from, a heading or another list at the margin first.
 */

const ORDERED_ITEM = /^(\d{1,9})([.)])( +)\S/
const MARGIN_BLOCK = /^(#{1,6}\s|[-*+]\s|>|\d{1,9}[.)]\s)/
const FENCE = /^ {0,3}(`{3,}|~{3,}|\$\$)/
/** A line that is no paragraph text: a divider (---, ***, ___) or a setext underline (===, ---). */
const DIVIDER_OR_UNDERLINE = /^ {0,3}(([-*_])( *\2){2,}|=+|-+) *$/

const indentOf = (line: string) => line.length - line.trimStart().length

/** The fence that opens a block on this line, or undefined. A `$$` line holding a second `$$` (`$$x^2$$`, `$$a$$ so`) closes itself: it opens nothing. */
function blockOpener(line: string): string | undefined {
  const opener = FENCE.exec(line)?.[1]
  if (opener === '$$' && line.indexOf('$$', line.indexOf('$$') + 2) !== -1) return undefined
  return opener
}

/** Is this line, sitting just above a list item, paragraph text that the item would run into? */
function isParagraphLine(line: string): boolean {
  return line.trim() !== '' && !DIVIDER_OR_UNDERLINE.test(line) && !FENCE.test(line) && !(indentOf(line) === 0 && MARGIN_BLOCK.test(line))
}

export function joinBrokenLists(text: string): string {
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  let item: { number: number; delimiter: string; contentIndent: number } | null = null
  let segmentStart = -1
  let blockInGap = false
  let blockEndedAt = -1
  let fence: string | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const opener = blockOpener(line)
    if (fence !== null) {
      // Inside a block: only its own closing fence ends it.
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) {
        fence = null
        blockEndedAt = i
      }
      continue
    }

    const marker = indentOf(line) === 0 ? ORDERED_ITEM.exec(line) : null
    if (marker) {
      const number = Number(marker[1])
      if (
        item && marker[2] === item.delimiter && number === item.number + 1 && segmentStart >= 0 &&
        blockInGap && i - 1 >= segmentStart && (blockEndedAt === i - 1 || isParagraphLine(lines[i - 1]))
      ) {
        indentSegment(lines, segmentStart, i, item.contentIndent)
      }
      item = { number, delimiter: marker[2], contentIndent: marker[1].length + 1 + marker[3].length }
      segmentStart = i + 1
      blockInGap = false
      continue
    }

    if (opener) {
      fence = opener
      if (item && indentOf(line) < item.contentIndent) blockInGap = true
      continue
    }
    if (item && line.trim() !== '' && indentOf(line) === 0 && MARGIN_BLOCK.test(line)) {
      // A heading, a quote or another list at the margin: the numbered list really ended.
      item = null
      segmentStart = -1
      blockInGap = false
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
    const opener = blockOpener(line)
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
