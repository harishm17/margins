const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})([^]*)$/

/**
 * Tells, line by line from the top, whether a line is part of a code block, its fences included. A block ends at a fence of
 * the same character that is at least as long as the one that opened it, so a longer fence can hold a shorter one.
 * ai-service/app/services/document_processor/markdown_lines.py reads pages by the same rule.
 */
export function codeLines(): (line: string) => boolean {
  let open = ''
  return (line) => {
    const [, fence = '', after = ''] = FENCE.exec(line) ?? []
    if (!open) {
      open = fence
      return fence !== ''
    }
    if (fence.startsWith(open) && !after.trim()) open = ''
    return true
  }
}
