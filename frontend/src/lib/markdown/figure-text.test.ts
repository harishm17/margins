import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { modelText, withoutFigureLines } from './figure-text'

const chunk = 'Before.\n\n![Figure 4.1: A sorted array.](figure:p4-1)\n\nMiddle.\n\n![](figure:d-2)\n\nAfter.'

describe('figure lines as the web app sends them on', () => {
  it('model text names the page and the caption and never the storage key (same form as ai-service model_text)', () => {
    assert.equal(modelText(chunk), 'Before.\n\n[Figure on page 4: Figure 4.1: A sorted array.]\n\nMiddle.\n\n[Figure]\n\nAfter.')
  })

  it('a note quotes the words of the file without the figure lines', () => {
    assert.equal(withoutFigureLines(chunk), 'Before.\n\nMiddle.\n\nAfter.')
  })

  it('leave text without a figure line as it was', () => {
    const plain = 'A line ![not a figure](https://x.example/a.png) stays.\n\n$$ x_i $$'
    assert.equal(modelText(plain), plain)
    assert.equal(withoutFigureLines(plain), plain)
  })
})
