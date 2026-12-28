/**
 * Repairs lists that a code or maths block written at the start of the line broke. Model-written steps often leave the block
 * unindented, and in markdown a line that is not indented into an item ends the item. Two cases:
 *
 * 1. The block opens on the item's own line ("1. ```python") and its lines or its closing fence stand left of the item's
 *    text. The item then holds an empty block, and the closing fence opens one that swallows the rest of the text. The block
 *    is moved into the item (`indentItemBlocks`).
 * 2. The block stands under a numbered item. The next item ("3. ...") cannot start a list straight after a paragraph line
 *    (only a list starting at 1 may), so it runs into that paragraph as plain text (finding 93). That is the only case
 *    joined: the next item goes on with the numbering, the gap between the two items holds a block at the margin, and the
 *    line just before the next item is a paragraph line or the end of that block. Everything between the two items is then
 *    moved into the earlier item, its own indentation kept.
 *
 * Anything else already renders as written and is left alone: a blank line before the item (a list may start after
 * one), a divider or setext underline before it, a break the numbering does not go on
 * from, a heading or another list at the margin first.
 */

import { BLOCK_PREFIX, closesFence, indentOf, leavesItem, openBlock, openingFence, type OpenBlock } from './code-fences'

const ORDERED_ITEM = /^(\d{1,9})([.)])( +)\S/
const MARGIN_BLOCK = /^(#{1,6}\s|[-*+]\s|>|\d{1,9}[.)]\s)/
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/
/** A `$$` line holding a second `$$` (`$$x^2$$`, `$$a$$ so`) closes itself: it opens nothing. */
const DISPLAY = new RegExp(String.raw`^(${BLOCK_PREFIX})(\$\$)(?!.*\$\$)`)
const BLOCK_MARK = /^ {0,3}(`{3,}|~{3,}|\$\$)/
/** A line that is no paragraph text: a divider (---, ***, ___) or a setext underline (===, ---). */
const DIVIDER_OR_UNDERLINE = /^ {0,3}(([-*_])( *\2){2,}|=+|-+) *$/

/** The code or maths block that opens on this line. */
const blockOpener = (line: string): OpenBlock | null => openingFence(line) ?? openBlock(DISPLAY.exec(line))
const closesBlock = (line: string, block: OpenBlock) => (block.mark === '$$' ? line.trim() === '$$' : closesFence(line, block))

/** Is this line, sitting just above a list item, paragraph text that the item would run into? */
function isParagraphLine(line: string): boolean {
  return line.trim() !== '' && !DIVIDER_OR_UNDERLINE.test(line) && !BLOCK_MARK.test(line) && !(indentOf(line) === 0 && MARGIN_BLOCK.test(line))
}

/** Where the block that opens on the line of a list item was meant to end, or -1 when the item only names a fence ("- ``` opens a block"). */
function itemBlockEnd(lines: string[], start: number, block: OpenBlock): number {
  const language = lines[start].slice(block.column + block.mark.length).trim()
  const next = lines[start + 1] ?? ''
  if (/\s/.test(language) || next.trim() === '' || (!language && LIST_ITEM.test(next))) return -1
  const indented = !leavesItem(next, block)
  for (let i = start + 1; i < lines.length; i++) {
    if (closesBlock(lines[i], block)) return i
    // Never closed: another block starts first, or the item ends after lines that were in it.
    if (blockOpener(lines[i])?.mark.startsWith(block.mark) || (indented && leavesItem(lines[i], block))) return -1
  }
  return -1
}

/** Moves a block that opens on the line of a list item, but goes on left of the item's text, into the item. */
export function indentItemBlocks(text: string): string {
  const lines = text.split('\n')
  let open: OpenBlock | null = null
  for (let i = 0; i < lines.length; i++) {
    if (open && leavesItem(lines[i], open)) open = null
    if (open) {
      if (closesBlock(lines[i], open)) open = null
      continue
    }
    open = blockOpener(lines[i])
    const end = open?.column ? itemBlockEnd(lines, i, open) : -1
    if (!open || end === -1) continue
    const { column } = open
    const written = lines.slice(i + 1, end).filter((line) => line.trim() !== '')
    const shift = written.reduce((most, line) => Math.max(most, column - indentOf(line)), 0)
    for (let j = i + 1; j < end; j++) if (lines[j].trim() !== '') lines[j] = ' '.repeat(shift) + lines[j]
    lines[end] = ' '.repeat(Math.max(0, column - indentOf(lines[end]))) + lines[end]
    open = null
    i = end
  }
  return lines.join('\n')
}

export function joinBrokenLists(text: string): string {
  if (!text.includes('\n')) return text
  const lines = indentItemBlocks(text).split('\n')
  // `block` is the one that opened on the item's own line.
  let item: { number: number; delimiter: string; contentIndent: number; block: OpenBlock | null } | null = null
  let segmentStart = -1
  let blockInGap = false
  let blockEndedAt = -1
  let open: OpenBlock | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (open && leavesItem(line, open)) {
      // The item ended inside its own block: what follows cannot be moved into it.
      if (item?.block === open) item = null
      open = null
    }
    if (open) {
      // Inside a block: only its own closing fence ends it.
      if (closesBlock(line, open)) {
        open = null
        blockEndedAt = i
      }
      continue
    }

    open = blockOpener(line)
    const marker = indentOf(line) === 0 ? ORDERED_ITEM.exec(line) : null
    if (marker) {
      const number = Number(marker[1])
      if (
        item && marker[2] === item.delimiter && number === item.number + 1 && segmentStart >= 0 &&
        blockInGap && i - 1 >= segmentStart && (blockEndedAt === i - 1 || isParagraphLine(lines[i - 1]))
      ) {
        indentSegment(lines, segmentStart, i, item.contentIndent, item.block)
      }
      item = { number, delimiter: marker[2], contentIndent: marker[1].length + 1 + marker[3].length, block: open }
      segmentStart = i + 1
      blockInGap = false
      continue
    }

    if (item && line.trim() !== '' && indentOf(line) === 0 && MARGIN_BLOCK.test(line)) {
      // A heading, a quote or another list at the margin: the numbered list really ended.
      item = null
      segmentStart = -1
      blockInGap = false
    }
    if (open && item && indentOf(line) < item.contentIndent) blockInGap = true
  }
  return lines.join('\n')
}

/**
 * Moves lines [start, end) into the item above them. A line left of the item's text moves right by the item's indent; a
 * block that starts left of it moves whole, its inner lines by the same amount, so code and maths keep their own layout.
 * Lines already inside the item stay where they are, those of the block that opened on its own line too.
 */
function indentSegment(lines: string[], start: number, end: number, contentIndent: number, itemBlock: OpenBlock | null) {
  const pad = ' '.repeat(contentIndent)
  let open = itemBlock
  let moved = false
  for (let i = start; i < end; i++) {
    const line = lines[i]
    if (open && leavesItem(line, open)) open = null
    if (open) {
      if (moved && line.trim() !== '') lines[i] = pad + line
      if (closesBlock(line, open)) open = null
      continue
    }
    moved = line.trim() !== '' && indentOf(line) < contentIndent
    if (moved) lines[i] = pad + line
    open = blockOpener(line)
  }
}
