import * as React from 'react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { ImageText } from './safe-components'

/**
 * Figures of a stored file in markdown. The readers write a picture, chart or diagram into a chunk as one line,
 * `![caption](figure:p4-2)`, and the web app serves the image at `/api/materials/<id>/figures/<key>` for the file's owner.
 *
 * The renderer shows such an image only when the page names the file the text comes from (`figureBaseFor`). Model-written
 * text is rendered without one, so a `figure:` image there is plain text and the browser requests nothing (SEC-L6); an
 * image with any other address is plain text everywhere.
 */
export const FIGURE_SRC = /^figure:([A-Za-z0-9._-]{1,40})$/

export function figureBaseFor(materialId: string): string {
  return `/api/materials/${encodeURIComponent(materialId)}/figures`
}

/** react-markdown's URL filter, widened to pass `figure:` addresses when there is a base. */
export function figureUrlTransform(figureBase?: string) {
  return (url: string) => (figureBase && FIGURE_SRC.test(url) ? url : defaultUrlTransform(url))
}

export function figureComponents(figureBase?: string): Components {
  if (!figureBase) return {}
  return {
    img({ src, alt }) {
      const key = typeof src === 'string' ? FIGURE_SRC.exec(src)?.[1] : undefined
      if (!key) return <ImageText src={src} alt={alt} />
      const caption = (alt ?? '').trim()
      return (
        <span className="md-figure">
          {/* eslint-disable-next-line @next/next/no-img-element -- an owner-only route; the image is sized by the file */}
          <img src={`${figureBase}/${encodeURIComponent(key)}`} alt={caption || 'A figure from this file'} loading="lazy" decoding="async" />
          {caption ? (
            <span className="md-figure-caption" aria-hidden="true">
              {caption}
            </span>
          ) : null}
        </span>
      )
    },
  }
}
