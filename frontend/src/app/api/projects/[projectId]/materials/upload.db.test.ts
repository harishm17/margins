/**
 * The upload route writes the file's row before it reads the file, so a course knows a file is on its way from the first byte:
 * its counts include it and topics are not planned without it (a plan made while a slow upload was still arriving was made
 * again when it landed, replacing the list the student was checking). However an upload ends short of a stored file, its row
 * goes with whatever was written; a file removed while it uploads is not brought back when its last bytes land.
 * Runs against a migrated Postgres (DATABASE_URL); skipped without one.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

type Prisma = typeof import('@/lib/db/prisma').prisma

let prisma: Prisma
let available = false
let userId = ''
let projectId = ''
let POST: typeof import('./route').POST
let materialCounts: typeof import('@/server/queries/material-status').materialCounts
let openStoredFile: typeof import('@/lib/storage/files').openStoredFile

before(async () => {
  ;({ prisma } = await import('@/lib/db/prisma'))
  available = await prisma.$queryRaw`SELECT 1 FROM pending_file_deletions LIMIT 1`.then(
    () => true,
    () => false
  )
  if (!available) return
  process.env.UPLOAD_HEARTBEAT_MS = '50'
  ;({ POST } = await import('./route'))
  ;({ materialCounts } = await import('@/server/queries/material-status'))
  ;({ openStoredFile } = await import('@/lib/storage/files'))
  const session = await import('@/lib/auth/get-session')
  const user = await prisma.user.create({ data: { email: `upload-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com` } })
  userId = user.id
  session.setTestSession({ user: { id: user.id, email: user.email, name: null } })
  projectId = (await prisma.project.create({ data: { userId, name: 'A course' } })).id
})

after(async () => {
  if (userId) await prisma.user.deleteMany({ where: { id: userId } })
})

const PDF_START = Buffer.from('%PDF-1.4\n')
const LENGTH = 4096

/** An upload whose body the test feeds: the first bytes now, the rest (or an early end) when the test says. */
function startUpload() {
  const id = randomUUID()
  let feed!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = controller
      controller.enqueue(new Uint8Array(PDF_START))
    },
  })
  const url = `http://localhost/api/projects/${projectId}/materials?category=lecture_notes&filename=slow.pdf&id=${id}`
  // duplex: a streamed body (Node's fetch types do not list it yet).
  const init = { method: 'POST', body, headers: { 'content-type': 'application/pdf', 'content-length': String(LENGTH) }, duplex: 'half' }
  const request = new NextRequest(new Request(url, init as RequestInit))
  const response = POST(request, { params: Promise.resolve({ projectId }) })
  return {
    id,
    response,
    finish() {
      feed.enqueue(new Uint8Array(LENGTH - PDF_START.length).fill(32))
      feed.close()
    },
    endShort() {
      feed.close()
    },
  }
}

async function rowOf(id: string) {
  return prisma.material.findUnique({ where: { id }, select: { validationStatus: true, gcsPath: true } })
}

async function until(check: () => Promise<boolean>) {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('timed out')
}

test('a file is a row of its course from the first byte, and an upload that ends short leaves no row and no file', async (t) => {
  if (!available) return t.skip('no database')
  const upload = startUpload()
  await until(async () => (await rowOf(upload.id)) !== null)
  assert.equal((await rowOf(upload.id))?.validationStatus, 'uploading')
  assert.deepEqual(await materialCounts(userId, projectId), { readyCount: 0, processingCount: 1 })

  // The row holds the final stored path from the start, and the part written so far is a file at it.
  const path = (await rowOf(upload.id))!.gcsPath
  assert.match(path, /^(local|s3):\/\//)
  await until(async () => (await openStoredFile(path)) !== null)
  upload.endShort()
  assert.equal((await upload.response).status, 400)
  assert.equal(await rowOf(upload.id), null)
  assert.equal(await openStoredFile(path), null)
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path } }), 0)
})

test('an upload that streams keeps its row fresh, and a failed finish step still drops the row and the file', async (t) => {
  if (!available) return t.skip('no database')
  const upload = startUpload()
  await until(async () => (await rowOf(upload.id)) !== null)
  const first = (await prisma.material.findUniqueOrThrow({ where: { id: upload.id } })).uploadedAt
  // Heartbeat (UPLOAD_HEARTBEAT_MS, set short for this file): the reaper judges a lost request by this time.
  await until(async () => (await prisma.material.findUniqueOrThrow({ where: { id: upload.id } })).uploadedAt > first)

  const path = (await rowOf(upload.id))!.gcsPath
  // A finish transaction that throws (here the job insert is refused for this course) must not leave the row behind.
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION refuse_jobs() RETURNS trigger AS $$ BEGIN
      IF NEW.project_id = '${projectId}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
  await prisma.$executeRawUnsafe('CREATE TRIGGER refuse_jobs BEFORE INSERT ON processing_jobs FOR EACH ROW EXECUTE FUNCTION refuse_jobs()')
  try {
    upload.finish()
    assert.equal((await upload.response).status, 500)
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER refuse_jobs ON processing_jobs')
    await prisma.$executeRawUnsafe('DROP FUNCTION refuse_jobs()')
  }
  assert.equal(await rowOf(upload.id), null)
  assert.equal(await openStoredFile(path), null)
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path } }), 0)
})

test('cancelling at 100% (the row read before the finish landed) still queues the file the row holds now', async (t) => {
  if (!available) return t.skip('no database')
  const upload = startUpload()
  await until(async () => (await rowOf(upload.id)) !== null)
  const path = (await rowOf(upload.id))!.gcsPath
  const { deleteMaterial } = await import('@/lib/materials/references')
  const queued = await prisma.$transaction((tx) => deleteMaterial(tx, { id: upload.id, projectId, gcsPath: 'stale/earlier/read.pdf' }))
  assert.deepEqual(queued, [path])
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path } }), 1)
  await prisma.pendingFileDeletion.deleteMany({ where: { path } })
  upload.endShort()
  await upload.response
})

test('a file removed while it uploads stays removed when its last bytes land', async (t) => {
  if (!available) return t.skip('no database')
  const upload = startUpload()
  await until(async () => (await rowOf(upload.id)) !== null)
  const path = (await rowOf(upload.id))!.gcsPath
  await prisma.material.delete({ where: { id: upload.id } })

  upload.finish()
  assert.equal((await upload.response).status, 409)
  assert.equal(await rowOf(upload.id), null)
  // The file did land at the path the row held, so this is a real deletion: nothing is left on disk, and no row is owed.
  assert.equal(await openStoredFile(path), null)
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path } }), 0)
})

test('dismissing a failed upload (only if still uploading) never removes a file the server kept', async (t) => {
  if (!available) return t.skip('no database')
  const { deleteMaterial } = await import('@/lib/materials/references')
  const dismiss = (id: string, gcsPath: string) =>
    prisma.$transaction((tx) => deleteMaterial(tx, { id, projectId, gcsPath }, { onlyIfUploading: true }))
  // The connection dropped after the last byte landed: the browser shows an error, the server holds a real file.
  const kept = startUpload()
  await until(async () => (await rowOf(kept.id)) !== null)
  kept.finish()
  assert.equal((await kept.response).status, 200)
  const row = (await rowOf(kept.id))!
  assert.equal(await dismiss(kept.id, row.gcsPath), null)
  assert.equal((await rowOf(kept.id))?.validationStatus, 'pending')
  assert.notEqual(await openStoredFile(row.gcsPath), null)
  // A row still uploading goes, with its file queued.
  const ghost = startUpload()
  await until(async () => (await rowOf(ghost.id)) !== null)
  const ghostPath = (await rowOf(ghost.id))!.gcsPath
  assert.deepEqual(await dismiss(ghost.id, ghostPath), [ghostPath])
  ghost.endShort()
  await ghost.response
  await prisma.pendingFileDeletion.deleteMany({ where: { path: ghostPath } })
})
