/**
 * The figure line of a chunk (`![Figure 3.2: The energy levels of hydrogen](figure:p4-2)`) in the two other forms the web
 * app needs. The line itself is written by the readers in ai-service (`document_processor/figures.py`, which has the same
 * pattern); the browser draws it as an image (`figure-components.tsx`).
 *
 * - `modelText`: what a model is sent, `[Figure on page 4: The energy levels of hydrogen]`, never the storage key.
 * - `withoutFigureLines`: what a student's note quotes, the words of the file.
 */
const FIGURE_LINE = /^!\[([^\]\n]*)\]\(figure:([A-Za-z0-9._-]{1,40})\)[ \t]*$/gm

export function modelText(text: string): string {
  if (!text.includes('](figure:')) return text
  return text.replace(FIGURE_LINE, (_line, alt: string, key: string) => {
    const page = /^p(\d+)-\d+$/.exec(key)?.[1]
    const label = page ? `Figure on page ${page}` : 'Figure'
    const caption = alt.trim()
    return caption ? `[${label}: ${caption}]` : `[${label}]`
  })
}

export function withoutFigureLines(text: string): string {
  if (!text.includes('](figure:')) return text
  return text.replace(FIGURE_LINE, '').replace(/\n{3,}/g, '\n\n').trim()
}
