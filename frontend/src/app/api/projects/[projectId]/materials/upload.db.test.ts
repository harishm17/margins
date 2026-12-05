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

  const path = (await rowOf(upload.id))!.gcsPath
  upload.endShort()
  assert.equal((await upload.response).status, 400)
  assert.equal(await rowOf(upload.id), null)
  // Removed at once; the queue keeps the promise only while a removal is still owed.
  assert.equal(await openStoredFile(path), null)
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path, doneAt: null } }), 0)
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
  // Removed at once; the queue keeps the promise only while a removal is still owed.
  assert.equal(await openStoredFile(path), null)
  assert.equal(await prisma.pendingFileDeletion.count({ where: { path, doneAt: null } }), 0)
})
