import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import { figureBaseFor } from './figure-base'
import { figureComponents, figureUrlTransform } from './figure-components'
import { safeComponents } from './safe-components'

const html = (source: string) =>
  renderToStaticMarkup(React.createElement(ReactMarkdown, { components: safeComponents }, source))

const withFigures = (source: string, base?: string) =>
  renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      { components: { ...safeComponents, ...figureComponents(base) }, urlTransform: figureUrlTransform(base) },
      source
    )
  )

describe('markdown images', () => {
  it('are never an <img>: the alt text and the address are shown as text, and nothing is requested', () => {
    const out = html('Look: ![a diagram of a heap](https://tracker.example/pixel.png?q=secret) and ![](http://x.example/a.gif)')
    assert.doesNotMatch(out, /<img/i)
    assert.doesNotMatch(out, /<(a|link|source|picture|video|iframe)\b/i)
    assert.match(out, /a diagram of a heap/)
    assert.match(out, /\(https:\/\/tracker\.example\/pixel\.png\?q=secret\)/)
    assert.match(out, /Image/)
  })

  it('also covers reference-style images', () => {
    const out = html('![chart][c]\n\n[c]: https://tracker.example/c.png')
    assert.doesNotMatch(out, /<img/i)
    assert.match(out, /https:\/\/tracker\.example\/c\.png/)
  })

  it('are what the shared renderer uses', () => {
    // markdown.tsx imports stylesheets, which this runner cannot load, so check that the renderer spreads these in.
    const source = readFileSync(path.resolve(__dirname, '../../components/ui/markdown.tsx'), 'utf8')
    assert.match(source, /from '@\/lib\/markdown\/safe-components'/)
    assert.match(source, /\.\.\.safeComponents/)
  })
})

describe('figure lines in a stored file\'s text', () => {
  const line = 'Before.\n\n![Figure 4.1: A sorted array.](figure:p4-1)\n\nAfter.'

  it('show the stored image with its caption when the page names the file', () => {
    const out = withFigures(line, figureBaseFor('mat 1'))
    assert.match(out, /<img src="\/api\/materials\/mat%201\/figures\/p4-1" alt="Figure 4\.1: A sorted array\."/)
    assert.match(out, /md-figure-caption/)
  })

  it('stay plain text without a file: model-written text can never load an image, even from our own route', () => {
    for (const out of [withFigures(line), html(line)]) {
      assert.doesNotMatch(out, /<img/i)
      assert.match(out, /Figure 4\.1: A sorted array\./)
      assert.doesNotMatch(out, /figure:/)
    }
  })

  it('do not open other addresses, even with a file named', () => {
    const out = withFigures('![x](https://tracker.example/p.png) ![y](/api/materials/other/figures/p1-1) ![z](figure:../x)', figureBaseFor('m'))
    assert.doesNotMatch(out, /<img/i)
  })
})
