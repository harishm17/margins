/**
 * Copies the sample course bundle (bundle.ts) into a student's account: a course like any other, with no model call and no job.
 *
 * - Every row gets a new id; ids inside stored JSON follow through the same map (`remapIds`).
 * - The uploaded files and figure images are written under `<userId>/<courseId>/`, the same layout an upload makes, so course
 *   deletion, material deletion, account deletion and the storage sweeper treat them like any upload. The bundle's own files
 *   are only read.
 * - All rows go in one transaction; the files are written first and removed again if the transaction fails or is not needed.
 * - Counted like a new course: the course and storage quotas (lib/api/quota.ts), and the route's mutation limit.
 * - A second request does not make a second course: it returns the first (`created: false`). The check runs under an advisory
 *   lock in the transaction, and a partial unique index on (user_id, sample_key) holds if that is ever bypassed.
 *
 * The copy starts as a finished course: status active, files valid with no jobs, topics confirmed, concepts in use. What the
 * student does in it is theirs.
 */
import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { QuotaExceededError, assertQuota, quota } from '@/lib/api/quota'
import { deleteStoredFolder, generateMaterialPath, queueDeletionAfterFailure, storedFolderPath, uploadStream } from '@/lib/storage/files'
import { logServerError } from '@/lib/ops/log'
import { bundleFilePath, decodeVector, readBundle, remapIds, sampleCourseDir, type Bundle } from './bundle'

export type SampleCopyResult = { projectId: string; created: boolean }

const BATCH = 400
const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
}

/** Thrown inside the transaction when the student already has the sample: rolls it back so the caller can clean up and open the first. */
class AlreadyCopied extends Error {
  constructor(readonly projectId: string) {
    super('The sample course is already in this account')
  }
}

const json = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull => (value === null || value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue))

function chunked<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH))
  return out
}

async function existingCopy(db: Pick<Prisma.TransactionClient, 'project'>, userId: string, key: string): Promise<string | null> {
  const found = await db.project.findFirst({ where: { userId, sampleKey: key }, select: { id: true } })
  return found?.id ?? null
}

async function writeFiles(bundle: Bundle, userId: string, projectId: string, materialIds: Map<string, string>): Promise<Map<string, string>> {
  // Stored path of each material (by bundle id) and figure (by bundle id).
  const stored = new Map<string, string>()
  for (const material of bundle.course.materials) {
    const materialId = materialIds.get(material.id) as string
    const relative = generateMaterialPath(userId, projectId, materialId, material.filename)
    const type = CONTENT_TYPES[path.extname(material.filename).toLowerCase()]
    stored.set(material.id, await uploadStream(createReadStream(bundleFilePath(bundle.dir, material.file)), relative, type))
    const folder = relative.slice(0, relative.lastIndexOf('/'))
    for (const figure of material.figures) {
      const extension = path.extname(figure.file)
      const figurePath = `${folder}/figures/${figure.key.replace(/[^a-zA-Z0-9-]/g, '_')}-${randomUUID().slice(0, 8)}${extension}`
      stored.set(figure.id, await uploadStream(createReadStream(bundleFilePath(bundle.dir, figure.file)), figurePath, figure.mime))
    }
  }
  return stored
}

async function removeCopiedFiles(userId: string, projectId: string): Promise<void> {
  const folder = storedFolderPath(`${userId}/${projectId}/`)
  try {
    await deleteStoredFolder(folder)
  } catch (error) {
    logServerError('Sample course: could not remove the copied files; the deletion queue will retry', error)
    await queueDeletionAfterFailure(folder, 'sample_copy_failed')
  }
}

/** Insert pgvector columns Prisma cannot write: `table.column` for each (id, text form) pair. */
async function setVectors(tx: Prisma.TransactionClient, table: 'material_chunks' | 'concepts', column: string, rows: { id: string; vector: string | null }[]) {
  const withVector = rows.filter((row): row is { id: string; vector: string } => row.vector !== null)
  for (const part of chunked(withVector)) {
    await tx.$executeRawUnsafe(
      `UPDATE ${table} AS t SET ${column} = v.e::vector FROM unnest($1::text[], $2::text[]) AS v(id, e) WHERE t.id = v.id`,
      part.map((row) => row.id),
      part.map((row) => row.vector)
    )
  }
}

/**
 * Copies the sample into the account. Returns the student's copy: the new course, or the one they already had.
 * Throws `QuotaExceededError` when the account is at its course or storage cap, and `BundleError` when the bundle is unusable.
 */
export async function addSampleCourse(user: { id: string }, options: { bundleDir?: string } = {}): Promise<SampleCopyResult> {
  const bundle = await readBundle(options.bundleDir ?? sampleCourseDir())
  const { manifest, course } = bundle
  const userId = user.id

  const already = await existingCopy(prisma, userId, manifest.id)
  if (already) return { projectId: already, created: false }

  // Refuse before any file is written when the account is full; the transaction below checks again under the lock.
  const totalBytes = course.materials.reduce((sum, material) => sum + material.sizeBytes + material.figures.reduce((s, f) => s + f.sizeBytes, 0), 0)
  const full = await prisma.$transaction(async (tx) => (await quota(tx, user, 'courses')) ?? (await quota(tx, user, 'storage', { bytes: totalBytes })))
  if (full) throw new QuotaExceededError(full)

  // New ids for every row, and the map that rewrites ids found inside stored JSON.
  const ids = new Map<string, string>()
  const fresh = (oldId: string) => {
    const id = randomUUID()
    ids.set(oldId.toLowerCase(), id)
    return id
  }
  const projectId = randomUUID()
  const materialIds = new Map<string, string>(course.materials.map((material) => [material.id, fresh(material.id)]))
  for (const unit of course.units) fresh(unit.id)
  for (const topic of course.topics) fresh(topic.id)
  for (const concept of course.concepts) fresh(concept.id)
  for (const claim of course.claims) fresh(claim.id)
  for (const material of course.materials) {
    for (const chunk of material.chunks) fresh(chunk.id)
    for (const figure of material.figures) fresh(figure.id)
  }
  const mapped = (oldId: string) => ids.get(oldId.toLowerCase()) as string
  const mappedOrNull = (oldId: string | null) => (oldId ? (ids.get(oldId.toLowerCase()) ?? null) : null)

  let stored: Map<string, string>
  try {
    stored = await writeFiles(bundle, userId, projectId, materialIds)
  } catch (error) {
    await removeCopiedFiles(userId, projectId)
    throw error
  }

  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sample-course:${userId}:${manifest.id}`}))`
        const raced = await existingCopy(tx, userId, manifest.id)
        if (raced) throw new AlreadyCopied(raced)
        await assertQuota(tx, user, 'courses')
        await assertQuota(tx, user, 'storage', { bytes: totalBytes })

        const now = new Date()
        await tx.project.create({
          data: {
            id: projectId,
            userId,
            name: manifest.name,
            description: manifest.description,
            status: 'active',
            sampleKey: manifest.id,
            sampleCredit: manifest.credit,
            // Nothing to convert: the copy has no history, and its concepts are in use from the first view.
            evidenceBackfilledAt: now,
          },
        })
        await tx.unit.createMany({
          data: course.units.map((unit) => ({ id: mapped(unit.id), projectId, title: unit.title, summary: unit.summary, orderIndex: unit.orderIndex, weekLabel: unit.weekLabel })),
        })

        for (const material of course.materials) {
          const materialId = materialIds.get(material.id) as string
          await tx.material.create({
            data: {
              id: materialId,
              projectId,
              category: material.category,
              filename: material.filename,
              gcsPath: stored.get(material.id) as string,
              sizeBytes: BigInt(material.sizeBytes),
              validationStatus: 'valid',
              validationNotes: material.validationNotes,
              metadata: json(remapIds(material.metadata, ids)),
              uploadPosition: material.uploadPosition,
              validatedAt: now,
              role: material.role,
              styleProfile: json(material.styleProfile),
              examTopicMap: json(remapIds(material.examTopicMap, ids)),
            },
          })
          if (material.figures.length > 0) {
            await tx.materialFigure.createMany({
              data: material.figures.map((figure) => ({
                id: mapped(figure.id),
                materialId,
                key: figure.key,
                page: figure.page,
                caption: figure.caption,
                mime: figure.mime,
                width: figure.width,
                height: figure.height,
                sizeBytes: figure.sizeBytes,
                storagePath: stored.get(figure.id) as string,
              })),
            })
          }
          for (const part of chunked(material.chunks)) {
            await tx.materialChunk.createMany({
              data: part.map((chunk) => ({
                id: mapped(chunk.id),
                materialId,
                chunkText: chunk.chunkText,
                sectionHierarchy: chunk.sectionHierarchy,
                pageStart: chunk.pageStart,
                pageEnd: chunk.pageEnd,
                chunkIndex: chunk.chunkIndex,
                tokenCount: chunk.tokenCount,
              })),
            })
          }
          await setVectors(tx, 'material_chunks', 'chunk_embedding', material.chunks.map((chunk) => ({ id: mapped(chunk.id), vector: decodeVector(chunk.embedding) })))
        }

        const topicsWithConcepts = new Set(course.concepts.map((concept) => concept.topicId))
        await tx.topic.createMany({
          data: course.topics.map((topic) => ({
            id: mapped(topic.id),
            projectId,
            name: topic.name,
            description: topic.description,
            keywords: topic.keywords,
            orderIndex: topic.orderIndex,
            sourceMaterialIds: topic.sourceMaterialIds.map(mapped),
            userConfirmed: true,
            // A topic with concepts uses them from the first view: there is no history to convert.
            evidenceBackfilledAt: topicsWithConcepts.has(topic.id) ? now : null,
            unitId: mappedOrNull(topic.unitId),
            objectives: topic.objectives,
            prerequisiteIds: topic.prerequisiteIds.map(mapped),
            estimatedMinutes: topic.estimatedMinutes,
            examRelevant: topic.examRelevant,
          })),
        })
        for (const topic of course.topics) {
          const topicId = mapped(topic.id)
          await tx.topicSource.createMany({
            data: topic.sources.map((source) => ({
              topicId,
              materialId: mapped(source.materialId),
              pageStart: source.pageStart,
              pageEnd: source.pageEnd,
              chunkIndexStart: source.chunkIndexStart,
              chunkIndexEnd: source.chunkIndexEnd,
              role: source.role,
            })),
          })
          for (const part of chunked(topic.chunkMappings)) {
            await tx.topicChunkMapping.createMany({
              data: part.map((mapping) => ({ topicId, chunkId: mapped(mapping.chunkId), relevanceScore: mapping.relevanceScore, relevanceSource: mapping.relevanceSource })),
            })
          }
          await tx.topicContent.createMany({
            data: topic.content.map((row) => ({
              topicId,
              contentType: row.contentType,
              contentData: json(remapIds(row.contentData, ids)) as Prisma.InputJsonValue,
              metadata: json(remapIds(row.metadata, ids)),
            })),
          })
          await tx.topicQuiz.createMany({
            data: topic.quizzes.map((quiz) => ({ topicId, kind: quiz.kind, questions: json(remapIds(quiz.questions, ids)) as Prisma.InputJsonValue })),
          })
        }

        await tx.concept.createMany({
          data: course.concepts.map((concept) => ({
            id: mapped(concept.id),
            projectId,
            topicId: mapped(concept.topicId),
            name: concept.name,
            summary: concept.summary,
            kind: concept.kind,
            orderIndex: concept.orderIndex,
            objectiveIndexes: concept.objectiveIndexes,
            difficultyPrior: concept.difficultyPrior,
            status: 'active',
            origin: 'llm',
          })),
        })
        await setVectors(tx, 'concepts', 'embedding', course.concepts.map((concept) => ({ id: mapped(concept.id), vector: decodeVector(concept.embedding) })))
        for (const part of chunked(course.claims)) {
          await tx.conceptClaim.createMany({
            data: part.map((claim) => ({
              id: mapped(claim.id),
              conceptId: mapped(claim.conceptId),
              text: claim.text,
              quote: claim.quote,
              materialId: mapped(claim.materialId),
              chunkId: mappedOrNull(claim.chunkId),
              pageStart: claim.pageStart,
              pageEnd: claim.pageEnd,
              orderIndex: claim.orderIndex,
            })),
          })
        }
        for (const part of chunked(course.edges)) {
          await tx.conceptEdge.createMany({
            data: part.map((edge) => ({
              projectId,
              sourceId: mapped(edge.sourceId),
              targetId: mapped(edge.targetId),
              type: edge.type,
              weight: edge.weight,
              confidence: edge.confidence,
              origin: 'llm',
              status: edge.status,
              evidenceQuote: edge.evidenceQuote,
            })),
          })
        }
      },
      { timeout: 120_000, maxWait: 10_000 }
    )
  } catch (error) {
    await removeCopiedFiles(userId, projectId)
    if (error instanceof AlreadyCopied) return { projectId: error.projectId, created: false }
    // A unique-index violation is the same race, lost at the database instead of at the lock.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const winner = await existingCopy(prisma, userId, manifest.id)
      if (winner) return { projectId: winner, created: false }
    }
    throw error
  }
  return { projectId, created: true }
}
