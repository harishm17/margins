/**
 * Writes a sample course bundle (bundle.ts) from a course in a database. Run once, after the real pipeline has read the
 * files and written every topic: `npx tsx scripts/export-sample-course.ts` (frontend/scripts) is the command line for it.
 *
 * Only what the course is goes in: the confirmed topics with their sources, mappings, content and quiz banks, the readable
 * files with their chunks, figures and stored bytes, and the active concepts with their claims and edges. Nothing a student did.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { openStoredFile } from '@/lib/storage/files'
import {
  BUNDLE_VERSION,
  encodeVector,
  type BundleChunk,
  type BundleClaim,
  type BundleConcept,
  type BundleCourse,
  type BundleEdge,
  type BundleManifest,
  type BundleMaterial,
  type BundleTopic,
  type SampleCredit,
} from './bundle'

/** The four kinds of content a topic page shows; the warm-up bank and the concepts are checked on their own. */
const CORE_CONTENT = ['section_notes', 'solved_examples', 'interactive_examples', 'topic_quiz'] as const

export type ExportReport = {
  manifest: BundleManifest
  files: number
  bytes: number
  /** Things that make the course less than finished: a topic with no notes, no warm-up bank, no concepts. Empty for a course the pipeline completed. */
  warnings: string[]
}

type Db = Pick<PrismaClient, 'project' | 'unit' | 'material' | 'materialChunk' | 'topic' | 'concept' | 'conceptClaim' | 'conceptEdge' | '$queryRaw'>

const EXTENSION_BY_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg' }

async function readStored(storagePath: string): Promise<Buffer> {
  const stored = await openStoredFile(storagePath)
  if (!stored) throw new Error(`The stored file is missing: ${storagePath}`)
  const parts: Buffer[] = []
  for await (const part of stored.stream()) parts.push(Buffer.from(part as Buffer))
  return Buffer.concat(parts)
}

const safeName = (name: string) => name.replace(/[^a-zA-Z0-9.-]/g, '_')

export async function exportSampleCourse(
  db: Db,
  options: { projectId: string; outDir: string; id: string; credit: SampleCredit; name?: string; description?: string | null }
): Promise<ExportReport> {
  const { projectId, outDir } = options
  const project = await db.project.findUnique({ where: { id: projectId } })
  if (!project) throw new Error(`No course ${projectId}`)

  const warnings: string[] = []
  const [units, materials, topics] = await Promise.all([
    db.unit.findMany({ where: { projectId }, orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }] }),
    db.material.findMany({
      where: { projectId, validationStatus: 'valid' },
      orderBy: [{ uploadPosition: 'asc' }, { uploadedAt: 'asc' }, { id: 'asc' }],
      include: { figures: { orderBy: { key: 'asc' } }, materialChunks: { orderBy: { chunkIndex: 'asc' } } },
    }),
    db.topic.findMany({
      where: { projectId, userConfirmed: true },
      orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
      include: {
        sources: true,
        topicChunkMappings: true,
        content: { orderBy: { contentType: 'asc' } },
        topicQuizzes: { where: { kind: { in: ['standard', 'warmup', 'review_bank'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    }),
  ])
  if (materials.length === 0) throw new Error('The course has no readable file')
  if (topics.length === 0) throw new Error('The course has no confirmed topic')

  const materialIds = new Set(materials.map((material) => material.id))
  const chunkIds = new Set(materials.flatMap((material) => material.materialChunks.map((chunk) => chunk.id)))
  const topicIds = new Set(topics.map((topic) => topic.id))

  // Embeddings are a column Prisma cannot read: one query for the chunks, one for the concepts.
  const chunkVectors = new Map(
    (
      await db.$queryRaw<{ id: string; e: string | null }[]>`
        SELECT c.id, c.chunk_embedding::text AS e FROM material_chunks c
        WHERE c.material_id IN (SELECT id FROM materials WHERE project_id = ${projectId})`
    ).map((row) => [row.id, row.e])
  )
  const conceptVectors = new Map(
    (await db.$queryRaw<{ id: string; e: string | null }[]>`SELECT id, embedding::text AS e FROM concepts WHERE project_id = ${projectId}`).map((row) => [
      row.id,
      row.e,
    ])
  )

  // The bundle's own files are replaced; anything else in the folder (its README) stays.
  for (const own of ['files', 'manifest.json', 'course.json']) await rm(path.join(outDir, own), { recursive: true, force: true })
  await mkdir(path.join(outDir, 'files'), { recursive: true })
  let files = 0
  let bytes = 0
  const put = async (relative: string, data: Buffer) => {
    const target = path.join(outDir, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, data)
    files += 1
    bytes += data.length
  }

  const bundleMaterials: BundleMaterial[] = []
  for (const [index, material] of materials.entries()) {
    const folder = `files/m${index + 1}`
    const file = `${folder}/${safeName(material.filename)}`
    await put(file, await readStored(material.gcsPath))
    const figures = []
    for (const figure of material.figures) {
      const extension = EXTENSION_BY_MIME[figure.mime]
      if (!extension) throw new Error(`Figure ${figure.key} of ${material.filename} has an image type the bundle does not carry: ${figure.mime}`)
      const figureFile = `${folder}/figures/${safeName(figure.key)}.${extension}`
      await put(figureFile, await readStored(figure.storagePath))
      figures.push({
        id: figure.id,
        key: figure.key,
        page: figure.page,
        caption: figure.caption,
        mime: figure.mime,
        width: figure.width,
        height: figure.height,
        sizeBytes: figure.sizeBytes,
        file: figureFile,
      })
    }
    const chunks: BundleChunk[] = material.materialChunks.map((chunk) => ({
      id: chunk.id,
      chunkIndex: chunk.chunkIndex,
      chunkText: chunk.chunkText,
      embedding: encodeVector(chunkVectors.get(chunk.id) ?? null),
      sectionHierarchy: chunk.sectionHierarchy,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      tokenCount: chunk.tokenCount,
    }))
    bundleMaterials.push({
      id: material.id,
      category: material.category,
      filename: material.filename,
      sizeBytes: Number(material.sizeBytes),
      validationNotes: material.validationNotes,
      metadata: material.metadata,
      uploadPosition: material.uploadPosition,
      role: material.role,
      styleProfile: material.styleProfile,
      examTopicMap: material.examTopicMap,
      file,
      figures,
      chunks,
    })
  }

  const concepts = await db.concept.findMany({
    where: { projectId, status: 'active', origin: 'llm', topicId: { in: [...topicIds] } },
    orderBy: [{ topicId: 'asc' }, { orderIndex: 'asc' }, { id: 'asc' }],
  })
  const conceptIds = new Set(concepts.map((concept) => concept.id))
  const [claims, edges] = await Promise.all([
    db.conceptClaim.findMany({
      where: { conceptId: { in: [...conceptIds] }, materialId: { in: [...materialIds] } },
      orderBy: [{ conceptId: 'asc' }, { orderIndex: 'asc' }, { id: 'asc' }],
    }),
    db.conceptEdge.findMany({
      where: { projectId, origin: 'llm', status: { not: 'rejected' }, sourceId: { in: [...conceptIds] }, targetId: { in: [...conceptIds] } },
      orderBy: [{ sourceId: 'asc' }, { targetId: 'asc' }, { type: 'asc' }],
    }),
  ])

  const bundleTopics: BundleTopic[] = topics.map((topic) => {
    const types = new Set(topic.content.map((row) => row.contentType))
    for (const type of CORE_CONTENT) if (!types.has(type)) warnings.push(`${topic.name}: no ${type}`)
    if (!topic.topicQuizzes.some((quiz) => quiz.kind === 'warmup')) warnings.push(`${topic.name}: no warm-up bank`)
    if (!concepts.some((concept) => concept.topicId === topic.id)) warnings.push(`${topic.name}: no concepts`)
    return {
      id: topic.id,
      name: topic.name,
      description: topic.description,
      keywords: topic.keywords,
      orderIndex: topic.orderIndex,
      sourceMaterialIds: topic.sourceMaterialIds.filter((id) => materialIds.has(id)),
      unitId: topic.unitId,
      objectives: topic.objectives,
      prerequisiteIds: topic.prerequisiteIds.filter((id) => topicIds.has(id)),
      estimatedMinutes: topic.estimatedMinutes,
      examRelevant: topic.examRelevant,
      sources: topic.sources
        .filter((source) => materialIds.has(source.materialId))
        .map((source) => ({
          materialId: source.materialId,
          pageStart: source.pageStart,
          pageEnd: source.pageEnd,
          chunkIndexStart: source.chunkIndexStart,
          chunkIndexEnd: source.chunkIndexEnd,
          role: source.role,
        })),
      chunkMappings: topic.topicChunkMappings
        .filter((mapping) => chunkIds.has(mapping.chunkId))
        .map((mapping) => ({ chunkId: mapping.chunkId, relevanceScore: mapping.relevanceScore, relevanceSource: mapping.relevanceSource })),
      content: topic.content.map((row) => ({ contentType: row.contentType, contentData: row.contentData, metadata: row.metadata })),
      quizzes: topic.topicQuizzes.map((quiz) => ({ kind: quiz.kind, questions: quiz.questions })),
    }
  })

  const bundleConcepts: BundleConcept[] = concepts.map((concept) => ({
    id: concept.id,
    topicId: concept.topicId,
    name: concept.name,
    summary: concept.summary,
    kind: concept.kind,
    orderIndex: concept.orderIndex,
    objectiveIndexes: concept.objectiveIndexes,
    difficultyPrior: concept.difficultyPrior,
    embedding: encodeVector(conceptVectors.get(concept.id) ?? null),
  }))
  const bundleClaims: BundleClaim[] = claims.map((claim) => ({
    id: claim.id,
    conceptId: claim.conceptId,
    text: claim.text,
    quote: claim.quote,
    materialId: claim.materialId,
    chunkId: claim.chunkId && chunkIds.has(claim.chunkId) ? claim.chunkId : null,
    pageStart: claim.pageStart,
    pageEnd: claim.pageEnd,
    orderIndex: claim.orderIndex,
  }))
  const bundleEdges: BundleEdge[] = edges.map((edge) => ({
    sourceId: edge.sourceId,
    targetId: edge.targetId,
    type: edge.type,
    weight: edge.weight,
    confidence: edge.confidence,
    status: edge.status,
    evidenceQuote: edge.evidenceQuote,
  }))

  const course: BundleCourse = {
    units: units.map((unit) => ({ id: unit.id, title: unit.title, summary: unit.summary, orderIndex: unit.orderIndex, weekLabel: unit.weekLabel })),
    materials: bundleMaterials,
    topics: bundleTopics,
    concepts: bundleConcepts,
    claims: bundleClaims,
    edges: bundleEdges,
  }
  const manifest: BundleManifest = {
    version: BUNDLE_VERSION,
    id: options.id,
    name: options.name ?? project.name,
    description: options.description === undefined ? project.description : options.description,
    credit: options.credit,
    counts: {
      materials: bundleMaterials.length,
      topics: bundleTopics.length,
      chunks: bundleMaterials.reduce((sum, material) => sum + material.chunks.length, 0),
      figures: bundleMaterials.reduce((sum, material) => sum + material.figures.length, 0),
    },
  }
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n'
  const courseJson = JSON.stringify(course)
  await writeFile(path.join(outDir, 'manifest.json'), manifestJson)
  await writeFile(path.join(outDir, 'course.json'), courseJson)
  bytes += Buffer.byteLength(manifestJson) + Buffer.byteLength(courseJson)
  return { manifest, files, bytes, warnings }
}

