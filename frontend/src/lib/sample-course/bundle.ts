/**
 * The sample course bundle: one ready course made once by the real pipeline from openly licensed material, kept as files in
 * the repository, and copied into a student's account on request (copy.ts) with no model call.
 *
 * A bundle is a folder:
 *
 *   manifest.json   version, id, the credit block, the course name and the counts: small, so Home can offer the course
 *                   without reading the course itself
 *   course.json     the rows (`BundleCourse`): everything a course is and nothing a student did. Ids are the ones of the
 *                   course it was exported from; a copy gives every row a new id and rewrites each id found inside stored
 *                   JSON (sources on notes and quiz items, concept and claim ids) through the same map.
 *   files/          the uploaded files and the figure images, at the paths the rows name
 *
 * Left out on purpose: progress, quiz and exam attempts, learning signals, evidence, concept memory, review schedules, voice
 * and chat sessions, notes, drafts, tutor state, usage rows, jobs, exams and the voice question cache (these are made when the
 * student asks, as on any course).
 *
 * It lives in the repository (frontend/sample-course) rather than in storage: it is versioned with the code that reads it, a
 * copy needs no bucket credentials or network (local runs, tests and e2e copy the same way), and it stays a few MB. The
 * material is CC BY, so the credit has to ship with the files it covers; keeping both in one folder makes that hard to lose.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

/** Bumped when the shape of `course.json` changes. A bundle of another version is refused, not guessed at. */
export const BUNDLE_VERSION = 1

export const SAMPLE_COURSE_DIR_ENV = 'SAMPLE_COURSE_DIR'

/** Where the real bundle lives: `frontend/sample-course` (the web app runs from `frontend`), or the folder the environment names. */
export function sampleCourseDir(env: Record<string, string | undefined> = process.env): string {
  return env[SAMPLE_COURSE_DIR_ENV] || path.join(/* turbopackIgnore: true */ process.cwd(), 'sample-course')
}

const creditSchema = z.object({
  title: z.string().min(1).max(300),
  authors: z.array(z.string().max(200)).max(50),
  licence: z.string().min(1).max(100),
  licenceUrl: z.string().max(500).optional(),
  sourceUrl: z.string().min(1).max(500),
  /** What was changed from the original material: "Cut to six lectures; no other change." */
  changes: z.string().max(1000),
})
export type SampleCredit = z.infer<typeof creditSchema>

const manifestSchema = z.object({
  version: z.number().int(),
  /** Stored on the copied course as `sampleKey`: one copy of each id per student. Letters, digits and dashes. */
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  name: z.string().min(1).max(200),
  description: z.string().max(1000).nullable(),
  credit: creditSchema,
  counts: z.object({ materials: z.number().int(), topics: z.number().int(), chunks: z.number().int(), figures: z.number().int() }),
})
export type BundleManifest = z.infer<typeof manifestSchema>

type Json = unknown

export type BundleFigure = {
  id: string
  key: string
  page: number | null
  caption: string
  mime: string
  width: number
  height: number
  sizeBytes: number
  /** Path inside the bundle folder. */
  file: string
}

export type BundleChunk = {
  id: string
  chunkIndex: number
  chunkText: string
  /** 384 float32 values, little-endian, base64: lossless and a third the size of the text form. Null when none was stored. */
  embedding: string | null
  sectionHierarchy: string | null
  pageStart: number | null
  pageEnd: number | null
  tokenCount: number | null
}

export type BundleMaterial = {
  id: string
  category: string
  filename: string
  sizeBytes: number
  validationNotes: string | null
  metadata: Json | null
  uploadPosition: number
  role: string
  styleProfile: Json | null
  examTopicMap: Json | null
  file: string
  figures: BundleFigure[]
  chunks: BundleChunk[]
}

export type BundleUnit = { id: string; title: string; summary: string | null; orderIndex: number; weekLabel: string | null }

export type BundleTopic = {
  id: string
  name: string
  description: string | null
  keywords: string[]
  orderIndex: number
  sourceMaterialIds: string[]
  unitId: string | null
  objectives: string[]
  prerequisiteIds: string[]
  estimatedMinutes: number | null
  examRelevant: boolean
  sources: { materialId: string; pageStart: number | null; pageEnd: number | null; chunkIndexStart: number; chunkIndexEnd: number; role: string }[]
  chunkMappings: { chunkId: string; relevanceScore: number; relevanceSource: string | null }[]
  content: { contentType: string; contentData: Json; metadata: Json | null }[]
  /** Quiz banks written by the pipeline: standard sets, the warm-up bank and the review bank. Retry sets are a student's, left out. */
  quizzes: { kind: string; questions: Json }[]
}

export type BundleConcept = {
  id: string
  topicId: string
  name: string
  summary: string
  kind: string
  orderIndex: number
  objectiveIndexes: number[]
  difficultyPrior: number
  embedding: string | null
}

export type BundleClaim = {
  id: string
  conceptId: string
  text: string
  quote: string
  materialId: string
  chunkId: string | null
  pageStart: number | null
  pageEnd: number | null
  orderIndex: number
}

export type BundleEdge = {
  sourceId: string
  targetId: string
  type: string
  weight: number
  confidence: number
  status: string
  evidenceQuote: string | null
}

export type BundleCourse = {
  units: BundleUnit[]
  materials: BundleMaterial[]
  topics: BundleTopic[]
  concepts: BundleConcept[]
  claims: BundleClaim[]
  edges: BundleEdge[]
}

export type Bundle = { dir: string; manifest: BundleManifest; course: BundleCourse }

export class BundleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BundleError'
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new BundleError(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** The manifest of a bundle folder, or null when the folder has none (no sample course is offered). A bundle that is there but unusable throws. */
export async function readManifest(dir: string): Promise<BundleManifest | null> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new BundleError(`Cannot read the sample course manifest: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = manifestSchema.safeParse(raw)
  if (!parsed.success) throw new BundleError(`The sample course manifest is not valid: ${parsed.error.message}`)
  if (parsed.data.version !== BUNDLE_VERSION) {
    throw new BundleError(`The sample course is bundle version ${parsed.data.version}; this app reads version ${BUNDLE_VERSION}.`)
  }
  return parsed.data
}

/** The whole bundle. Throws `BundleError` when it is missing, of another version, or does not hold together. */
export async function readBundle(dir: string): Promise<Bundle> {
  const manifest = await readManifest(dir)
  if (!manifest) throw new BundleError(`No sample course in ${dir}`)
  const course = (await readJson(path.join(dir, 'course.json'))) as BundleCourse
  for (const key of ['units', 'materials', 'topics', 'concepts', 'claims', 'edges'] as const) {
    if (!Array.isArray(course?.[key])) throw new BundleError(`course.json has no "${key}" list`)
  }
  // Every row that points at another points at one that is there; a bundle that does not hold together would copy into a broken course.
  const materialIds = new Set(course.materials.map((material) => material.id))
  const chunkIds = new Set(course.materials.flatMap((material) => material.chunks.map((chunk) => chunk.id)))
  const topicIds = new Set(course.topics.map((topic) => topic.id))
  const conceptIds = new Set(course.concepts.map((concept) => concept.id))
  const unitIds = new Set(course.units.map((unit) => unit.id))
  const problems: string[] = []
  for (const topic of course.topics) {
    if (topic.unitId && !unitIds.has(topic.unitId)) problems.push(`topic ${topic.name}: unknown unit`)
    for (const source of topic.sources) if (!materialIds.has(source.materialId)) problems.push(`topic ${topic.name}: unknown source file`)
    for (const mapping of topic.chunkMappings) if (!chunkIds.has(mapping.chunkId)) problems.push(`topic ${topic.name}: unknown chunk`)
  }
  for (const concept of course.concepts) if (!topicIds.has(concept.topicId)) problems.push(`concept ${concept.name}: unknown topic`)
  for (const claim of course.claims) {
    if (!conceptIds.has(claim.conceptId) || !materialIds.has(claim.materialId)) problems.push(`claim ${claim.id}: unknown concept or file`)
  }
  for (const edge of course.edges) if (!conceptIds.has(edge.sourceId) || !conceptIds.has(edge.targetId)) problems.push('an edge names an unknown concept')
  if (problems.length > 0) throw new BundleError(`The sample course does not hold together: ${problems.slice(0, 5).join('; ')}`)
  return { dir, manifest, course }
}

/** A file named by the bundle, as an absolute path inside the bundle's `files/` folder; anything that would leave it is refused. */
export function bundleFilePath(dir: string, relative: string): string {
  const root = path.resolve(/* turbopackIgnore: true */ dir, 'files')
  const full = path.resolve(/* turbopackIgnore: true */ dir, relative)
  if (!full.startsWith(root + path.sep)) throw new BundleError(`The bundle names a file outside its files folder: ${relative}`)
  return full
}

/** The sample course on offer (its manifest), or null when this deployment has no bundle. A broken bundle is logged and not offered. */
export async function sampleOffer(dir: string = sampleCourseDir()): Promise<BundleManifest | null> {
  try {
    return await readManifest(dir)
  } catch (error) {
    const { logServerError } = await import('@/lib/ops/log')
    logServerError('The sample course bundle cannot be read; it is not offered', error)
    return null
  }
}

/** One line for the screens: "From <title> by <authors>, <licence>." */
export function creditLine(credit: Pick<SampleCredit, 'title' | 'authors' | 'licence'>): string {
  const by = credit.authors.length > 0 ? ` by ${credit.authors.join(', ')}` : ''
  return `${credit.title}${by}, ${credit.licence}`
}

/** What a stored `Project.sampleCredit` holds, or null when it is empty or unreadable. */
export function readCredit(value: unknown): SampleCredit | null {
  const parsed = creditSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * The value with every id found in it replaced through `ids`, in strings and in object keys, at any depth. Ids that are not in
 * the map (a job id kept in metadata, say) are left as they are; nothing in a copy points at them.
 */
export function remapIds<T>(value: T, ids: ReadonlyMap<string, string>): T {
  if (typeof value === 'string') return value.replace(UUID, (id) => ids.get(id.toLowerCase()) ?? id) as T
  if (Array.isArray(value)) return value.map((item) => remapIds(item, ids)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[remapIds(key, ids)] = remapIds(item, ids)
    return out as T
  }
  return value
}

/** A pgvector value in its text form (`[0.1,0.2]`) as the bundle's base64 float32. */
export function encodeVector(text: string | null): string | null {
  if (!text) return null
  const numbers = JSON.parse(text) as number[]
  const buffer = Buffer.alloc(numbers.length * 4)
  numbers.forEach((n, i) => buffer.writeFloatLE(n, i * 4))
  return buffer.toString('base64')
}

/** The bundle's base64 float32 as pgvector's text form. */
export function decodeVector(encoded: string | null): string | null {
  if (!encoded) return null
  const buffer = Buffer.from(encoded, 'base64')
  const numbers: number[] = []
  for (let i = 0; i + 4 <= buffer.length; i += 4) numbers.push(buffer.readFloatLE(i))
  return `[${numbers.join(',')}]`
}
