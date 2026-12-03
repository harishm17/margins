
/**
 * A place in the student's files: a file and, for formats with pages, a page range. Topic
 * sources ("From lecture3.pdf, pp. 4-9") and the sources of a worked example, practice problem,
 * quiz question or exam question all have this shape. `materialId` links to the file viewer
 * (`viewerUrl` in `src/lib/chat/citations.ts` takes `{ materialId, filename, pageStart }`).
 */
export type SourceRef = {
  materialId: string | null
  filename: string
  pageStart: number | null
  pageEnd: number | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * `sources` of a generated item as stored (snake_case): [{ material_id, filename, page_start,
 * page_end }]. Entries without a file name are dropped; anything that is not a list gives [].
 */
export function parseSources(value: unknown): SourceRef[] {
  const sources: SourceRef[] = []
  for (const item of Array.isArray(value) ? value : []) {
    if (!isRecord(item)) continue
    const filename = typeof item.filename === 'string' ? item.filename.trim() : ''
    if (!filename) continue
    const page = (raw: unknown) => (typeof raw === 'number' && Number.isFinite(raw) ? raw : null)
    sources.push({
      materialId: typeof item.material_id === 'string' && item.material_id ? item.material_id : null,
      filename,
      pageStart: page(item.page_start),
      pageEnd: page(item.page_end) ?? page(item.page_start),
    })
  }
  return sources
}

/**
 * Wording and merging for source references: "From lecture3.pdf, p. 4" under a worked example,
 * "lecture3.pdf, pp. 4-9" in a topic header. Plain functions, usable on the server and in the
 * browser.
 */

/**
 * What a place in a file is counted in. A slide deck is read one slide per page, so its places are slides ("slide 3");
 * every other type counts pages. One rule for every sentence that words a place, so a deck is never cited by pages.
 */
export type PlaceUnit = 'page' | 'slide'

export function placeUnit(filename: string): PlaceUnit {
  return /\.pptx?$/i.test(filename.trim()) ? 'slide' : 'page'
}

/** "p. 4", "pp. 4-9" ("slide 4", "slides 4-9" for a deck), or "" for a file without places. */
export function formatPages(pageStart: number | null, pageEnd: number | null, unit: PlaceUnit = 'page'): string {
  if (pageStart === null) return ''
  const single = pageEnd === null || pageEnd === pageStart
  if (unit === 'slide') return single ? `slide ${pageStart}` : `slides ${pageStart}-${pageEnd}`
  return single ? `p. ${pageStart}` : `pp. ${pageStart}-${pageEnd}`
}

/** The same wording for a range stored as text ("4", "4-5"): "p. 4", "pp. 4-5", "slides 4-5". */
export function formatPageText(pages: string, filename: string): string {
  const text = pages.trim()
  const range = text.match(/^(\d+)\s*[-–]\s*(\d+)$/)
  if (range) return formatPages(Number(range[1]), Number(range[2]), placeUnit(filename))
  return /^\d+$/.test(text) ? formatPages(Number(text), null, placeUnit(filename)) : text
}

/** "lecture3.pdf, pp. 4-9" (just the file name when it has no pages). */
export function sourceText(source: Pick<SourceRef, 'filename' | 'pageStart' | 'pageEnd'>): string {
  const pages = formatPages(source.pageStart, source.pageEnd, placeUnit(source.filename))
  return pages ? `${source.filename}, ${pages}` : source.filename
}

/** "From lecture3.pdf, p. 4": the line under a worked example, practice problem or review item. */
export const fromLabel = (source: Pick<SourceRef, 'filename' | 'pageStart' | 'pageEnd'>): string => `From ${sourceText(source)}`

/** "From lecture3.pdf, p. 4 and notes.pdf, p. 2" for an item with several sources. */
export function fromLine(sources: readonly SourceRef[]): string {
  const texts = sources.map(sourceText)
  return texts.length === 0 ? '' : `From ${texts.join(' and ')}`
}

/**
 * One entry per file with its pages merged: ranges that touch or overlap become one, the rest
 * stay apart, in page order. Files keep the order they first appear in.
 */
export function mergeSources(sources: readonly SourceRef[]): SourceRef[] {
  const files = new Map<string, SourceRef[]>()
  for (const source of sources) {
    const key = source.materialId ?? source.filename
    const group = files.get(key)
    if (group) group.push(source)
    else files.set(key, [source])
  }
  const merged: SourceRef[] = []
  for (const group of files.values()) {
    const paged = group
      .filter((source) => source.pageStart !== null)
      .sort((a, b) => (a.pageStart as number) - (b.pageStart as number))
    const ranges: SourceRef[] = []
    for (const source of paged) {
      const last = ranges[ranges.length - 1]
      const end = source.pageEnd ?? (source.pageStart as number)
      if (last && (source.pageStart as number) <= (last.pageEnd ?? (last.pageStart as number)) + 1) {
        last.pageEnd = Math.max(last.pageEnd ?? (last.pageStart as number), end)
      } else {
        ranges.push({ ...source, pageEnd: end })
      }
    }
    merged.push(...(ranges.length > 0 ? ranges : [{ ...group[0], pageStart: null, pageEnd: null }]))
  }
  return merged
}

/** The words of one "Where to look" link: "p. 12" or "slide 4", with the idea's name when several are listed; the name alone when it has no place. */
export function pointerText(pointer: { page: number | null; unit: PlaceUnit; conceptName: string }, several: boolean): string {
  if (!pointer.page) return pointer.conceptName
  const place = formatPages(pointer.page, null, pointer.unit)
  return several ? `${place} (${pointer.conceptName})` : place
}

/**
 * The "Where to look" pointers that say something the card does not already: the card of a missed question ends with
 * "From lecture1.pdf, p. 2", so a pointer to p. 2 would give the same place twice. A pointer with no page names its idea
 * instead of a place, so it stays.
 */
export function pointersNotShown<P extends { page: number | null }>(pointers: readonly P[], shown: readonly SourceRef[] | undefined): P[] {
  const ranges = (shown ?? []).filter((source) => source.pageStart !== null)
  return pointers.filter(
    (pointer) => pointer.page === null || !ranges.some((source) => pointer.page! >= source.pageStart! && pointer.page! <= (source.pageEnd ?? source.pageStart!))
  )
}
