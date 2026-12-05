import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { joinBrokenLists } from './join-broken-lists'

const html = (source: string) =>
  renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkMath] }, joinBrokenLists(source)))

const count = (out: string, tag: string) => out.split(`<${tag}`).length - 1

describe('joinBrokenLists', () => {
  // Finding 93 (WF2, 2026-11-08): a worked example's item 2 held a ```text block written at the start of the line. The block
  // ended the list, and "3. Trace ..." after the next paragraph line ran into that paragraph as plain text.
  it('keeps a code block written at the start of the line inside its numbered item, and the items after it in the list', () => {
    const out = html(
      '1. Write the relation.\n2. Run it and list all correct outputs.\n```text\nA maps to 1\nB maps to 2\n```\nIs the relation a function?\n3. Trace the birthday matching algorithm.\n4. Explain why it works.'
    )
    assert.equal(count(out, 'ol'), 1)
    assert.equal(count(out, 'li'), 4)
    assert.match(out, /<li>[^]*Run it[^]*<pre><code[^>]*>A maps to 1\nB maps to 2\n<\/code><\/pre>[^]*Is the relation a function\?[^]*<\/li>/)
    assert.doesNotMatch(out, /3\. Trace/)
  })

  it('does the same for a display maths block, and keeps the block\'s own lines as written', () => {
    const out = html('1. Define $f$.\n2. Show that\n$$\nx^2 +\n  1\n$$\n3. Conclude.')
    assert.equal(count(out, 'ol'), 1)
    assert.equal(count(out, 'li'), 3)
    assert.match(out, /<li>Show that\n<pre><code class="language-math math-display">x\^2 \+\n {2}1<\/code><\/pre>\n<\/li>\n<li>Conclude/)
  })

  it('leaves text alone when the numbering does not go on, or something else starts at the margin first', () => {
    for (const text of [
      '1. One.\n2. Two.\n```text\ncode\n```\nAfter the list.',
      '1. One.\n2. Two.\n```text\ncode\n```\n5. Another list.',
      '1. One.\n2. Two.\n## Heading\n3. Three.',
      '1. One.\n2. Two.\n```text\n3. inside the code\n```',
      '- One.\n```text\ncode\n```\n- Two.',
      '1. One.\n2. Two:\n\n   ```text\n   code\n   ```\n3. Three.',
    ]) {
      assert.equal(joinBrokenLists(text), text)
    }
  })
})
