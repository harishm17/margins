/** The part of a hast tree (the HTML tree rehype plugins work on) this plugin looks at. */
export type HastNode = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const isElement = (node: HastNode, className: string) =>
  node.type === 'element' && Array.isArray(node.properties?.className) && (node.properties.className as string[]).includes(className)

/**
 * Keeps inline math and the characters stuck to it on one line: "$x$." or "($P(A)$)" or "$n$-th".
 * A formula is an atomic box, so the browser may break the line right after it and strand a full
 * stop or a comma on a line of its own. The formula and the unbroken text beside it go into one
 * no-wrap span; the space around it stays a normal break.
 */
export function rehypeBindMathPunctuation() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (!node.children || isElement(node, 'katex-display')) return
      const kids = node.children
      for (let i = 0; i < kids.length; i += 1) {
        const child = kids[i]
        if (isElement(child, 'katex')) {
          const wrapped: HastNode[] = [child]
          const before = kids[i - 1]
          const after = kids[i + 1]
          if (before?.type === 'text' && before.value) {
            const tail = /\S+$/.exec(before.value)
            if (tail) {
              before.value = before.value.slice(0, tail.index)
              wrapped.unshift({ type: 'text', value: tail[0] })
            }
          }
          if (after?.type === 'text' && after.value) {
            const head = /^\S+/.exec(after.value)
            if (head) {
              after.value = after.value.slice(head[0].length)
              wrapped.push({ type: 'text', value: head[0] })
            }
          }
          // The text that stays around the formula keeps its place; only the formula's slot is swapped.
          if (wrapped.length > 1) kids[i] = { type: 'element', tagName: 'span', properties: { className: ['math-bind'] }, children: wrapped }
        } else {
          walk(child)
        }
      }
    }
    walk(tree)
  }
}

/** "steps 1–5" or "(6–10)": two numbers joined by an en dash, with the bracket or stop beside them. */
const NUMBER_RANGE = /[([“"]?\d[\d.,]*–\d+(?:[.,]\d+)*[)\]”".,;:]*/g

/** Keeps a range of numbers on one line: a browser may otherwise break after the dash and leave "5)" on the next line. */
export function rehypeBindNumberRanges() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (!node.children || node.tagName === 'pre' || node.tagName === 'code' || isElement(node, 'katex')) return
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text' || !child.value?.includes('–')) {
          walk(child)
          return [child]
        }
        const parts: HastNode[] = []
        let from = 0
        for (const match of child.value.matchAll(NUMBER_RANGE)) {
          if (match.index > from) parts.push({ type: 'text', value: child.value.slice(from, match.index) })
          parts.push({ type: 'element', tagName: 'span', properties: { className: ['math-bind'] }, children: [{ type: 'text', value: match[0] }] })
          from = match.index + match[0].length
        }
        if (from === 0) return [child]
        if (from < child.value.length) parts.push({ type: 'text', value: child.value.slice(from) })
        return parts
      })
    }
    walk(tree)
  }
}
