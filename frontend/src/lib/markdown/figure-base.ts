/**
 * Where the figures of a stored file are served (figure-components.tsx draws them). In a file of its own: the reader needs only
 * this address, and the rest brings the whole markdown parser with it.
 */
export function figureBaseFor(materialId: string): string {
  return `/api/materials/${encodeURIComponent(materialId)}/figures`
}
