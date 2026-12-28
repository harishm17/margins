import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { indentItemBlocks, joinBrokenLists } from './join-broken-lists'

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

  // Each row: the input and what comes out. Text that already renders as written must come out unchanged; the review of
  // the first version (2026-12-05) found it joining a blank-line paragraph, a divider and a setext underline into the item.
  const cases: { name: string; text: string; expected?: string }[] = [
    { name: 'the numbering does not go on after a block', text: '1. One.\n2. Two.\n```text\ncode\n```\nAfter the list.' },
    { name: 'another list starts at 5', text: '1. One.\n2. Two.\n```text\ncode\n```\n5. Another list.' },
    { name: 'a heading ends the list', text: '1. One.\n2. Two.\n## Heading\n3. Three.' },
    { name: 'a numbered line inside the code', text: '1. One.\n2. Two.\n```text\n3. inside the code\n```' },
    { name: 'a bullet list', text: '- One.\n```text\ncode\n```\n- Two.' },
    { name: 'a block already indented into the item', text: '1. One.\n2. Two:\n\n   ```text\n   code\n   ```\n3. Three.' },
    { name: 'a paragraph after a blank line, no block', text: '1. One.\n2. Two.\n\nA paragraph.\n\n3. Three.' },
    { name: 'a paragraph line then the item, no block', text: '1. One.\n2. Two.\n\nA paragraph.\n3. Three.' },
    { name: 'a blank line right before the item, after a block', text: '1. One.\n2. Two.\n```text\ncode\n```\nText.\n\n3. Three.' },
    { name: 'a divider before the item', text: '1. One.\n2. Two.\n\n---\n3. Three.' },
    { name: 'a divider after a block', text: '1. One.\n2. Two.\n```text\ncode\n```\n---\n3. Three.' },
    { name: 'a setext underline before the item', text: '1. One.\n2. Two\n===\n3. Three.' },
    { name: 'a block that ends right on the item', text: '1. One.\n2. Two.\n```text\ncode\n```\n3. Three.', expected: '1. One.\n2. Two.\n   ```text\n   code\n   ```\n3. Three.' },
    { name: 'a one-line maths block opens nothing', text: '1. One.\n2. Two $$x^2$$\nand more.\n3. Three.' },
    { name: 'a one-line maths block with text after it opens nothing', text: '1. One.\n2. Two.\n$$a$$ so\nand more.\n3. Three.' },
    {
      name: 'a one-line maths block with a full stop after it does not hide a later broken list',
      text: '$$x^2$$.\n\n1. One.\n2. Two.\n```text\ncode\n```\nIs it?\n3. Three.',
      expected: '$$x^2$$.\n\n1. One.\n2. Two.\n   ```text\n   code\n   ```\n   Is it?\n3. Three.',
    },
    {
      name: 'a one-line maths block earlier does not hide a later broken list',
      text: '$$x^2$$\n\n1. One.\n2. Two.\n```text\ncode\n```\nIs it?\n3. Three.',
      expected: '$$x^2$$\n\n1. One.\n2. Two.\n   ```text\n   code\n   ```\n   Is it?\n3. Three.',
    },
  ]
  cases.push(
    {
      name: 'a broken list after a block on the line of its item',
      text: '1. ```python\nx = 1\n```\n```sh\nls\n     -l\n```\nmore text\n2. Done.',
      expected: '1. ```python\n   x = 1\n   ```\n   ```sh\n   ls\n        -l\n   ```\n   more text\n2. Done.',
    },
    {
      name: 'a broken list after an item that names a fence',
      text: '- ``` opens a block\n\n1. Run:\n```sh\nls\n```\nmore text\n2. Done.',
      expected: '- ``` opens a block\n\n1. Run:\n   ```sh\n   ls\n   ```\n   more text\n2. Done.',
    },
    {
      // The fence of step 2 was plain text, and the page showed the rest as code.
      name: 'steps that each start with a block, with a sentence at the margin between them',
      text: '1. ```python\nx = 1\n```\nThen print it:\n2. ```python\nprint(x)\n```\n\n## Next',
      expected: '1. ```python\n   x = 1\n   ```\n   Then print it:\n2. ```python\n   print(x)\n   ```\n\n## Next',
    },
    {
      name: 'a sentence at the margin after a block that is indented into the item',
      text: '1. Run:\n   ```sh\n   ls\n   ```\nThis lists the files.\n2. ```sh\n   cd\n   ```\n\n## Next',
      expected: '1. Run:\n   ```sh\n   ls\n   ```\n   This lists the files.\n2. ```sh\n   cd\n   ```\n\n## Next',
    },
    { name: 'the item\'s own block never closes', text: '1. ```python\n   x = 1\nstray text\n```sh\nls\n```\nmore text\n2. Next.' }
  )
  for (const { name, text, expected } of cases) {
    it(`${expected ? 'joins' : 'leaves alone'}: ${name}`, () => {
      assert.equal(joinBrokenLists(text), expected ?? text)
    })
  }
})

// A block on the item's own line whose lines stand left of the item's text: the item held an empty block and the page showed
// the rest of the notes as code (review of 2026-12-28). The AI service moves it before it stores a page, and its suite reads
// the same list (tests/test_document_processor.py), so the two copies of the rule cannot drift.
const ITEM_BLOCKS = path.resolve(__dirname, '../../../../ai-service/tests/fixtures/item_blocks.json')

describe('indentItemBlocks', () => {
  for (const { why, written, moved } of JSON.parse(readFileSync(ITEM_BLOCKS, 'utf8')) as { why: string; written: string; moved: string }[]) {
    it(`${moved === written ? 'leaves alone' : 'moves into the item'}: ${why}`, () => {
      assert.equal(indentItemBlocks(written), moved)
      assert.equal(indentItemBlocks(moved), moved)
    })
  }
})
