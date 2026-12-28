import { impactSentences, type DeleteImpact } from './delete-impact'

/** One file uploaded to take the place of others, and how that stands now. */
export type ReplaceOutcome = {
  filename: string
  /** The names of the files it replaces. */
  old: string[]
  /**
   * `reading`: the earlier copies are still there. `replaced`: read, and they are gone. `kept`: it could not be read, so they
   * stay. `read`: read, and they are still there: the AI service removes them on its next round (job_reaper.py, finish_replacements).
   */
  state: 'reading' | 'read' | 'replaced' | 'kept'
  /** Topics were built from the earlier copies. */
  builtTopics: boolean
  impact: DeleteImpact | null
}

const names = (items: ReplaceOutcome[]) => items.map((item) => item.filename).join(', ')
const copies = (items: ReplaceOutcome[]) => (items.reduce((sum, item) => sum + item.old.length, 0) === 1 ? 'copy' : 'copies')

/** What to tell the student about the files they are replacing: each file under its own result, the ones that need a look first. */
export function replaceNotice(items: ReplaceOutcome[]): { text: string; tone: 'neutral' | 'warning'; reviewTopics: boolean } | null {
  if (items.length === 0) return null
  const kept = items.filter((item) => item.state === 'kept')
  const replaced = items.filter((item) => item.state === 'replaced')
  const read = items.filter((item) => item.state === 'read')
  const reading = items.filter((item) => item.state === 'reading')
  const reviewTopics = replaced.some((item) => item.builtTopics)
  const text: string[] = []
  if (kept.length > 0) text.push(`Couldn't read ${names(kept)}, so your earlier ${copies(kept)} ${copies(kept) === 'copy' ? 'is' : 'are'} kept.`)
  if (replaced.length > 0) {
    const [only] = replaced
    const renamed = replaced.length === 1 && only.old.length === 1 && only.old[0] !== only.filename
    text.push(renamed ? `Replaced ${only.old[0]} with ${only.filename}.` : `Replaced the earlier ${copies(replaced)} of ${names(replaced)}.`)
    if (reviewTopics) text.push('Topics built from the old file keep their content, but their links to it no longer open.')
    const known = replaced.flatMap((item) => (item.impact ? [item.impact] : []))
    text.push(...impactSentences({ notes: known.reduce((sum, item) => sum + item.notes, 0), ideas: known.reduce((sum, item) => sum + item.ideas, 0) }))
  }
  if (read.length > 0) text.push(`${names(read)} ${read.length === 1 ? 'has' : 'have'} been read. The earlier ${copies(read)} will be removed in a few minutes.`)
  if (reading.length > 0) {
    text.push(`Replacing ${names(reading)}. The earlier ${copies(reading)} ${copies(reading) === 'copy' ? 'goes' : 'go'} once the new ${reading.length === 1 ? 'one is' : 'ones are'} read.`)
  }
  return { text: text.join(' '), tone: kept.length > 0 ? 'warning' : 'neutral', reviewTopics }
}
