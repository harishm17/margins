/**
 * API route for material uploads
 * POST /api/projects/[projectId]/materials?category=lecture_notes&filename=notes.pdf[&id=<uuid>][&position=<n>][&replaces=<id>,<id>]
 * (category: lecture_notes, book_chapters, sample_exams or syllabus; id: the file's id, chosen by the browser; replaces: the
 * files of this course it takes the place of, deleted once it has been read)
 *
 * The request body is the file itself (not multipart), so it can be checked and streamed to
 * storage without being held in memory. The size limit (MAX_UPLOAD_MB, default 25) is judged
 * from Content-Length before any of the body is read.
 */

import { logServerError } from '@/lib/ops/log'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { assertQuota, quotaErrorResponse } from '@/lib/api/quota'
import { Readable } from 'stream'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { requireAuth } from '@/lib/auth/get-session'
import { uploadStream, generateMaterialPath, recordStoredFile, storedPath } from '@/lib/storage/files'
import { deleteQueuedFilesNow, queueFileDeletions } from '@/lib/storage/pending-deletions'
import {
  IncompleteUploadError,
  InvalidSignatureError,
  UploadTooLargeError,
  checkContentLength,
  createSignatureCheck,
  createSizeLimiter,
  maxUploadBytes,
} from '@/lib/storage/upload-limits'
import { enqueueValidationJob, TaskEnqueueError } from '@/lib/tasks/dispatch'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { areRecordIds } from '@/lib/ids'
import { roleForCategory } from '@/lib/materials/role'
import { FILE_ORDER_NEWEST_FIRST } from '@/lib/reader/file-order'

const uploadSchema = z.object({
  category: z.enum(['lecture_notes', 'sample_exams', 'book_chapters', 'syllabus']),
})

/** The longest file name accepted; the name is stored and shown, so it is bounded. */
const MAX_FILENAME_CHARS = 255

const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.doc'])

function getExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf('.')
  if (dotIndex === -1) return ''
  return filename.slice(dotIndex).toLowerCase()
}

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/octet-stream', // Common fallback from browsers/OS integrations
  '',
])

const MAX_POSITION = 100_000

/** The most earlier copies one file can replace. */
const MAX_REPLACES = 50

/**
 * While a file streams in, its row's uploaded_at is touched this often. The AI service's reaper removes an upload row
 * untouched for UPLOAD_STALE_SECONDS (a few minutes, well above this), which is how a request lost to a restart is found.
 */
const HEARTBEAT_MS = Number(process.env.UPLOAD_HEARTBEAT_MS) || 30_000

/** The id the browser chose for the file (crypto.randomUUID). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** An upload that ended before its file was stored: its row goes, and the promise to remove what was written commits with it. */
async function dropUnfinishedUpload(materialId: string, path: string, reason: string): Promise<void> {
  try {
    const queued = await prisma.$transaction(async (tx) => {
      await tx.material.deleteMany({ where: { id: materialId, validationStatus: 'uploading' } })
      return queueFileDeletions(tx, [path], reason)
    })
    await deleteQueuedFilesNow(queued)
  } catch (error) {
    // The AI service's reaper removes an upload row left this way (job_reaper.py, stale uploads).
    logServerError('Could not remove an unfinished upload', error)
  }
}

/** The `position` query value as a whole number from 0 to MAX_POSITION; anything else (absent, negative, text) is 0. */
function parsedPosition(value: string | null): number {
  return value !== null && /^\d{1,6}$/.test(value) ? Math.min(Number(value), MAX_POSITION) : 0
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    // 1. Authenticate user
    const session = await requireAuth()
    const limited = await enforceMutationLimit(session.user.id)
    if (limited) return limited
    const { projectId } = await params

    // 2. Verify project ownership
    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        userId: session.user.id,
      },
    })

    if (!project) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      )
    }

    // 3. Validate input from the URL and headers: nothing here touches the body.
    const query = request.nextUrl.searchParams
    const filename = (query.get('filename') || '').trim()
    const validation = uploadSchema.safeParse({ category: query.get('category') })
    // The file's place in the batch the student chose it in (the files of a batch upload side by side, so arrival order says little).
    const position = parsedPosition(query.get('position'))
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Invalid category', details: validation.error },
        { status: 400 }
      )
    }
    if (!filename) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    const mimeType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (mimeType.startsWith('multipart/')) {
      return NextResponse.json(
        { error: 'Send the file as the request body, not as a form' },
        { status: 415 }
      )
    }

    if (filename.length > MAX_FILENAME_CHARS) {
      return NextResponse.json({ error: `File names can have up to ${MAX_FILENAME_CHARS} characters.` }, { status: 400 })
    }

    const extension = getExtension(filename)
    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      return NextResponse.json(
        { error: 'Unsupported file type. Supported: PDF, DOCX, PPTX, DOC' },
        { status: 400 }
      )
    }
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return NextResponse.json(
        { error: 'Invalid MIME type for selected document' },
        { status: 400 }
      )
    }

    // 4. Judge the size from Content-Length, before reading any of the body.
    const maxBytes = maxUploadBytes()
    const lengthCheck = checkContentLength(request.headers.get('content-length'), maxBytes)
    if (!lengthCheck.ok) {
      return NextResponse.json({ error: lengthCheck.message }, { status: lengthCheck.status })
    }
    if (!request.body) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }
    // 5. The file's row first, before any of the body is read, so the course knows a file is on its way from the moment the
    // student starts sending it: its counts include it, and topics are not planned without it (a plan made before a slow
    // upload landed was made again when it did, replacing the list the student was checking). The browser picks the id, so
    // its own row with the upload's progress and the server's row are known to be one file. The quotas are checked under
    // the lock as the row goes in, with the size the request states (Content-Length, which the stream is held to).
    const requestedId = query.get('id')
    if (requestedId !== null && !UUID.test(requestedId)) {
      return NextResponse.json({ error: 'Invalid upload id' }, { status: 400 })
    }
    // Only the shape is checked: an earlier copy may still be on its way, with no row yet. The delete looks the ids up among the
    // files of this course, so an id from anywhere else finds nothing.
    const replacesIds = [...new Set((query.get('replaces') ?? '').split(',').filter(Boolean))]
    if (replacesIds.length > MAX_REPLACES || !areRecordIds(...replacesIds)) {
      return NextResponse.json({ error: 'Invalid files to replace' }, { status: 400 })
    }
    const { randomUUID } = await import('crypto')
    const materialId = requestedId ?? randomUUID()
    // The row holds the file's final stored path from the start (what uploadStream returns for this key), so it never
    // changes and a delete or the reaper queues the real file whenever it happens.
    const storageKey = generateMaterialPath(session.user.id, projectId, materialId, filename)
    const gcsPath = storedPath(storageKey)
    const declaredBytes = lengthCheck.length
    try {
      await prisma.$transaction(async (tx) => {
        await assertQuota(tx, session.user, 'files', { projectId })
        await assertQuota(tx, session.user, 'storage', { bytes: declaredBytes })
        await tx.material.create({
          data: {
            id: materialId,
            projectId,
            category: validation.data.category,
            // Past exams and syllabi are known now; the validator sets the role of everything else.
            role: roleForCategory(validation.data.category),
            filename,
            uploadPosition: position,
            sizeBytes: BigInt(declaredBytes),
            validationStatus: 'uploading',
            gcsPath,
            metadata: { mimeType: mimeType || null, extension },
            replacesIds,
          },
        })
      })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return NextResponse.json({ error: 'This upload has already started.' }, { status: 409 })
      }
      throw error
    }

    // 6. Stream the body to storage, checking the size and the file signature on the way. However it ends short of a
    // stored file (refused, cut off, the student cancelled), the row goes, with whatever part of the file was written.
    // Everything from here to the end is covered by the finally: whatever throws, the row and what was written go unless
    // the finish step ran. The heartbeat keeps the row from looking lost to the reaper while bytes are still arriving.
    let finishRan = false
    const heartbeat = setInterval(() => {
      prisma.material
        .updateMany({ where: { id: materialId, validationStatus: 'uploading' }, data: { uploadedAt: new Date() } })
        .catch((error) => logServerError('Could not touch an upload row', error))
    }, HEARTBEAT_MS)
    try {
      const limiter = createSizeLimiter(maxBytes, lengthCheck.length)
      let storedFilePath: string
      try {
        storedFilePath = await uploadStream(
          Readable.fromWeb(request.body as import('stream/web').ReadableStream),
          storageKey,
          mimeType,
          [createSignatureCheck(extension), limiter.stream]
        )
      } catch (error) {
        if (error instanceof UploadTooLargeError) {
          return NextResponse.json({ error: error.message }, { status: 413 })
        }
        if (error instanceof InvalidSignatureError) {
          return NextResponse.json({ error: error.message }, { status: 400 })
        }
        if (error instanceof IncompleteUploadError) {
          return NextResponse.json({ error: error.message }, { status: 400 })
        }
        throw error
      }

      // 7. The file is stored: the row becomes a file to read, with its validation job, together. The row may be gone (the
      // student removed it while it uploaded, or the course or account was deleted); then the stored file is deleted too, so
      // nothing is left that no row points at.
      const finished = await recordStoredFile(storedFilePath, () =>
        prisma.$transaction(async (tx) => {
          const updated = await tx.material.updateMany({
            where: { id: materialId, projectId, validationStatus: 'uploading' },
            // uploadedAt is when the file arrived, as before rows were written first: file order and the reading time shown
            // count from it. While uploading it held the start, which is what the reaper's stale-upload check reads.
            data: { validationStatus: 'pending', gcsPath: storedFilePath, sizeBytes: BigInt(limiter.bytesSeen()), uploadedAt: new Date() },
          })
          if (updated.count === 0) return null
          const material = await tx.material.findUniqueOrThrow({ where: { id: materialId } })
          const job = await tx.processingJob.create({
            data: {
              userId: session.user.id,
              projectId,
              jobType: 'validate_material',
              status: 'pending',
              stage: 'validating',
              inputData: { materialId: material.id },
              progressPercent: 0,
            },
          })
          return { material, job }
        })
      )
      finishRan = true
      if (!finished) {
        await deleteQueuedFilesNow(await prisma.$transaction((tx) => queueFileDeletions(tx, [storedFilePath], 'upload_removed')))
        return NextResponse.json({ error: 'The file was removed while it uploaded.' }, { status: 409 })
      }
      const { material, job } = finished

      // 8. Enqueue validation task
      try {
        await enqueueValidationJob(job.id, material.id)
      } catch (enqueueError) {
        const retryable = enqueueError instanceof TaskEnqueueError
          ? enqueueError.retryable
          : true
        await prisma.processingJob.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            errorCode: retryable ? 'ENQUEUE_FAILED' : 'ENQUEUE_PERMANENT',
            errorMessage: 'Failed to enqueue validation job',
            retryable,
            completedAt: new Date(),
          },
        })

        // Row first, then the file, through the deletion queue: the row delete and the promise to remove the
        // file commit together, and a failed delete is retried by the AI service's reaper.
        const queued = await prisma.$transaction(async (tx) => {
          await tx.material.delete({ where: { id: material.id } })
          return queueFileDeletions(tx, [storedFilePath], 'upload_enqueue_failed')
        })
        await deleteQueuedFilesNow(queued)

        return NextResponse.json(
          { error: 'Failed to start material validation' },
          { status: 502 }
        )
      }
      // 9. Return response
      return NextResponse.json({
        material: {
          id: material.id,
          filename: material.filename,
          category: material.category,
          role: material.role,
          sizeBytes: material.sizeBytes.toString(),
          validationStatus: material.validationStatus,
          uploadedAt: material.uploadedAt,
        },
        jobId: job.id,
      })
    } finally {
      clearInterval(heartbeat)
      if (!finishRan) await dropUnfinishedUpload(materialId, gcsPath, 'upload_unfinished')
    }
  } catch (error) {
    const refused = quotaErrorResponse(error)
    if (refused) return refused
    logServerError('Material upload error', error)

    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      )
    }

    return NextResponse.json(
      { error: 'Failed to upload material' },
      { status: 500 }
    )
  }
}

// Kept for API clients; the UI reads this through server queries.
/**
 * GET /api/projects/[projectId]/materials
 * List all materials for a project
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    const session = await requireAuth()
    const { projectId } = await params

    // Verify project ownership
    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        userId: session.user.id,
      },
    })

    if (!project) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      )
    }

    // Fetch materials
    const materials = await prisma.material.findMany({
      where: { projectId },
      orderBy: [...FILE_ORDER_NEWEST_FIRST],
      select: {
        id: true,
        filename: true,
        category: true,
        role: true,
        sizeBytes: true,
        validationStatus: true,
        validationNotes: true,
        uploadedAt: true,
        validatedAt: true,
      },
    })

    return NextResponse.json({
      materials: materials.map(m => ({
        ...m,
        sizeBytes: m.sizeBytes.toString(),
      })),
    })
  } catch (error) {
    logServerError('Fetch materials error', error)

    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      )
    }

    return NextResponse.json(
      { error: 'Failed to fetch materials' },
      { status: 500 }
    )
  }
}
