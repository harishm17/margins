/**
 * The figure route: the owner gets the stored image, another student gets the same 404 as for an unknown figure.
 * Runs against a migrated Postgres (DATABASE_URL); skipped without one.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { NextRequest } from 'next/server'

type Prisma = typeof import('@/lib/db/prisma').prisma

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')

let prisma: Prisma
let available = false
let owner = ''
let stranger = ''
let materialId = ''
let file = ''
let setSession: (user: { id: string; email: string; name: string | null } | null) => void
let GET: typeof import('./materials/[materialId]/figures/[figureKey]/route').GET

before(async () => {
  ;({ prisma } = await import('@/lib/db/prisma'))
  const session = await import('@/lib/auth/get-session')
  setSession = (user) => session.setTestSession(user ? { user } : null)
  available = await prisma.$queryRaw`SELECT 1 FROM material_figures LIMIT 1`.then(
    () => true,
    () => false
  )
  if (!available) return
  ;({ GET } = await import('./materials/[materialId]/figures/[figureKey]/route'))
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const a = await prisma.user.create({ data: { email: `fig-a-${stamp}@example.com` } })
  const b = await prisma.user.create({ data: { email: `fig-b-${stamp}@example.com` } })
  owner = a.id
  stranger = b.id
  const project = await prisma.project.create({ data: { userId: a.id, name: 'A course' } })
  const material = await prisma.material.create({
    data: { projectId: project.id, category: 'lecture_notes', filename: 'a.pdf', gcsPath: `local://fig-${stamp}/materials/m/a.pdf`, sizeBytes: BigInt(10) },
  })
  materialId = material.id
  const relative = `fig-${stamp}/materials/m/figures/p1-1-abc.png`
  file = join('/tmp/margins-uploads', relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, PNG)
  await prisma.materialFigure.create({
    data: { materialId, key: 'p1-1', page: 1, caption: 'A tree', mime: 'image/png', width: 1, height: 1, sizeBytes: PNG.length, storagePath: `local://${relative}` },
  })
})

after(async () => {
  if (file) rmSync(dirname(dirname(dirname(file))), { recursive: true, force: true })
  if (owner) await prisma.user.deleteMany({ where: { id: { in: [owner, stranger] } } })
})

const call = (key: string) =>
  GET(new NextRequest(`http://localhost/api/materials/${materialId}/figures/${key}`), {
    params: Promise.resolve({ materialId, figureKey: key }),
  })

test('the owner gets the stored image; another student and an unknown key get 404', async (t) => {
  if (!available) return t.skip('no migrated test database')
  setSession({ id: owner, email: 'owner@example.com', name: null })
  const response = await call('p1-1')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG)
  assert.equal((await call('p9-9')).status, 404)

  setSession({ id: stranger, email: 'stranger@example.com', name: null })
  assert.equal((await call('p1-1')).status, 404)
})
