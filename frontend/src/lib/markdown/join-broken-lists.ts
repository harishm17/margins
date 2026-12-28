/**
 * Repairs lists that a code or maths block written at the start of the line broke. Model-written steps often leave the block
 * unindented, and in markdown a line that is not indented into an item ends the item. Two cases:
 *
 * 1. The block opens on the item's own line ("1. ```python") and its lines or its closing fence stand left of the item's
 *    text. The item then holds an empty block, and the closing fence opens one that swallows the rest of the text. The block
 *    is moved into the item (`indentItemBlocks`). The AI service does the same to the pages and notes it stores
 *    (`indent_item_blocks` in ai-service/app/services/document_processor/markdown_lines.py): change both together.
 * 2. A line at the margin follows the block of a numbered item, or the block itself stands at the margin. The next item
 *    ("3. ...") cannot start a list straight after a paragraph line (only a list starting at 1 may), so it runs into that
 *    paragraph as plain text (finding 93), and a block that opens on its line does too. That is the only case joined: the
 *    next item goes on with the numbering, the earlier item has a block, on its own line or under it, and the line just
 *    before the next item is a paragraph line or the end of a block. Everything between the two items is then moved into the
 *    earlier item, its own indentation kept.
 *
 * Anything else already renders as written and is left alone: a blank line before the item (a list may start after
 * one), a divider or setext underline before it, a break the numbering does not go on
 * from, a heading or another list at the margin first.
 */

import { blockOpening, blockReader, closesBlock, indentOf, isBlank, type Block } from './code-fences'

const ORDERED_ITEM = /^(\d{1,9})([.)])( +)\S/
const MARGIN_BLOCK = /^(#{1,6}\s|[-*+]\s|>|\d{1,9}[.)]\s)/
const BLOCK_MARK = /^ {0,3}(`{3,}|~{3,}|\$\$)/
/** A line that is no paragraph text: a divider (---, ***, ___) or a setext underline (===, ---). */
const DIVIDER_OR_UNDERLINE = /^ {0,3}(([-*_])( *\2){2,}|=+|-+) *$/

/** Is this line, sitting just above a list item, paragraph text that the item would run into? */
function isParagraphLine(line: string): boolean {
  return !isBlank(line) && !DIVIDER_OR_UNDERLINE.test(line) && !BLOCK_MARK.test(line) && !(indentOf(line) === 0 && MARGIN_BLOCK.test(line))
}

/**
 * The line that closes the block opened on the list item's line `start`, or -1 when none does: the item only names a fence
 * ("- ``` opens a block"), or its block was never closed. The bare fences up to the next line that can only open a block
 * tell which: blocks after the item use them in pairs, so an odd number means the first one closes the item's block.
 */
function itemBlockEnd(lines: string[], start: number, block: Block): number {
  let end = -1
  let bare = 0
  for (let i = start + 1; i < lines.length; i++) {
    if (closesBlock(lines[i], block)) {
      if (bare === 0) end = i
      bare += 1
    } else if (blockOpening(lines[i], true)?.mark.startsWith(block.mark)) break
  }
  return bare % 2 === 1 ? end : -1
}

/** Moves a block that opens on the line of a list item, but goes on left of the item's text, into the item. */
export function indentItemBlocks(text: string): string {
  const lines = text.split('\n')
  const read = blockReader(true)
  const moveRight = (index: number, by: number) => {
    if (!isBlank(lines[index])) lines[index] = ' '.repeat(Math.max(0, by)) + lines[index]
  }
  for (let i = 0; i < lines.length; i++) {
    const here = read(lines[i])
    if (!here?.opens || !here.block.column) continue
    const { column } = here.block
    const end = itemBlockEnd(lines, i, here.block)
    if (end === -1) continue
    const written = lines.slice(i + 1, end).filter((line) => !isBlank(line))
    const shift = written.reduce((most, line) => Math.max(most, column - indentOf(line)), 0)
    for (let j = i + 1; j < end; j++) moveRight(j, shift)
    moveRight(end, column - indentOf(lines[end]))
  }
  return lines.join('\n')
}

export function joinBrokenLists(text: string): string {
  if (!text.includes('\n')) return text
  const lines = indentItemBlocks(text).split('\n')
  const blocks = lines.map(blockReader(true))
  let item: { number: number; delimiter: string; contentIndent: number } | null = null
  let segmentStart = -1
  let hasBlock = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const here = blocks[i]
    if (here && !here.opens) continue

    const marker = indentOf(line) === 0 ? ORDERED_ITEM.exec(line) : null
    if (marker) {
      const number = Number(marker[1])
      const afterBlock = blocks[i - 1]?.block.closed ?? false
      if (
        item && marker[2] === item.delimiter && number === item.number + 1 && segmentStart >= 0 &&
        hasBlock && i - 1 >= segmentStart && (afterBlock || isParagraphLine(lines[i - 1]))
      ) {
        moveIntoItem(segmentStart, i, item.contentIndent)
      }
      // Nothing can be moved into an item whose own block never closes: it would become code.
      const unclosed = here !== null && !here.block.closed
      item = unclosed ? null : { number, delimiter: marker[2], contentIndent: marker[1].length + 1 + marker[3].length }
      segmentStart = i + 1
      hasBlock = here !== null
      continue
    }

    if (item && !isBlank(line) && indentOf(line) === 0 && MARGIN_BLOCK.test(line)) {
      // A heading, a quote or another list at the margin: the numbered list really ended.
      item = null
      segmentStart = -1
      hasBlock = false
    }
    if (here) hasBlock = true
  }
  return lines.join('\n')

  /**
   * Moves lines [start, end) into the item above them. A line left of the item's text moves right by the item's indent; a
   * block that starts left of it moves whole, its inner lines by the same amount, so code and maths keep their own layout.
   * Lines already inside the item stay where they are, those of the block that opened on its own line too.
   */
  function moveIntoItem(start: number, end: number, contentIndent: number) {
    let moved = false
    for (let i = start; i < end; i++) {
      const blank = isBlank(lines[i])
      if (!blocks[i] || blocks[i]!.opens) moved = !blank && indentOf(lines[i]) < contentIndent
      if (moved && !blank) lines[i] = ' '.repeat(contentIndent) + lines[i]
    }
  }
}
