/**
 * The sample course: copied from the fixture bundle (tests/fixtures/sample-course, made by the pipeline on the mock model)
 * into accounts, exported again, and deleted. Runs against a migrated Postgres (DATABASE_URL); skipped without one.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

type Prisma = typeof import('@/lib/db/prisma').prisma
type Modules = {
  copy: typeof import('./copy')
  bundle: typeof import('./bundle')
  exporter: typeof import('./export')
  files: typeof import('@/lib/storage/files')
  refs: typeof import('@/lib/materials/references')
  queued: typeof import('@/lib/storage/pending-deletions')
  courses: typeof import('@/server/queries/courses')
  course: typeof import('@/server/queries/course')
  warmup: typeof import('@/lib/learning/warmup-session')
  quota: typeof import('@/lib/api/quota')
}

const FIXTURE = path.resolve(__dirname, '../../../tests/fixtures/sample-course')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

let prisma: Prisma
let m: Modules
let available = false
let uploads = ''
let scratch = ''
const userIds: string[] = []

before(async () => {
  // The storage module reads its folder when it loads, so the folder is chosen before anything imports it.
  uploads = mkdtempSync(path.join(tmpdir(), 'margins-sample-uploads-'))
  scratch = mkdtempSync(path.join(tmpdir(), 'margins-sample-scratch-'))
  process.env.LOCAL_UPLOADS_DIR = uploads
  delete process.env.S3_BUCKET
  ;({ prisma } = await import('@/lib/db/prisma'))
  available = await prisma.$queryRaw`SELECT sample_key FROM projects LIMIT 1`.then(
    () => true,
    () => false
  )
  if (!available) return
  m = {
    copy: await import('./copy'),
    bundle: await import('./bundle'),
    exporter: await import('./export'),
    files: await import('@/lib/storage/files'),
    refs: await import('@/lib/materials/references'),
    queued: await import('@/lib/storage/pending-deletions'),
    courses: await import('@/server/queries/courses'),
    course: await import('@/server/queries/course'),
    warmup: await import('@/lib/learning/warmup-session'),
    quota: await import('@/lib/api/quota'),
  }
})

after(async () => {
  if (available) await prisma.user.deleteMany({ where: { id: { in: userIds } } })
  rmSync(uploads, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
  await prisma.$disconnect()
})

async function newUser(label: string) {
  const user = await prisma.user.create({ data: { email: `sample-${label}-${process.pid}-${Date.now()}@example.com` } })
  userIds.push(user.id)
  return user
}

const bundledIds = () => {
  const course = JSON.parse(readFileSync(path.join(FIXTURE, 'course.json'), 'utf8')) as import('./bundle').BundleCourse
  return new Set([
    ...course.materials.flatMap((material) => [material.id, ...material.chunks.map((chunk) => chunk.id), ...material.figures.map((figure) => figure.id)]),
    ...course.topics.map((topic) => topic.id),
    ...course.units.map((unit) => unit.id),
    ...course.concepts.map((concept) => concept.id),
    ...course.claims.map((claim) => claim.id),
  ])
}

const bundle = () => m.bundle.readBundle(FIXTURE)

test('a copy is a finished course of the account: new ids, its own files, no job, a warm-up that opens', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const { manifest, course } = await bundle()
  const user = await newUser('a')
  const copy = await m.copy.addSampleCourse(user, { bundleDir: FIXTURE })
  assert.equal(copy.created, true)

  const project = await prisma.project.findUniqueOrThrow({
    where: { id: copy.projectId },
    include: { topics: { orderBy: { orderIndex: 'asc' }, include: { content: true, topicQuizzes: true } }, materials: { include: { materialChunks: { orderBy: { chunkIndex: 'asc' } } } } },
  })
  assert.equal(project.userId, user.id)
  assert.equal(project.sampleKey, manifest.id)
  assert.equal(project.status, 'active')
  assert.deepEqual(project.topics.map((topic) => topic.name), course.topics.map((topic) => topic.name))
  assert.equal(project.topics.every((topic) => topic.userConfirmed && topic.content.length > 0), true)

  // Every id is new, including the ones kept inside stored JSON (a note's source file, a warm-up question's concept).
  const old = bundledIds()
  const ownIds = [project.id, ...project.topics.map((topic) => topic.id), ...project.materials.map((material) => material.id), ...project.materials.flatMap((material) => material.materialChunks.map((chunk) => chunk.id))]
  assert.equal(ownIds.some((id) => old.has(id)), false)
  const stored = JSON.stringify(project.topics.flatMap((topic) => [...topic.content.map((row) => [row.contentData, row.metadata]), ...topic.topicQuizzes.map((quiz) => quiz.questions)]))
  assert.equal((stored.match(UUID) ?? []).some((id) => old.has(id)), false, 'stored JSON still names an id of the bundle')
  const ours = new Set(ownIds)
  const claims = await prisma.conceptClaim.findMany({ where: { concept: { projectId: project.id } } })
  assert.ok(claims.length > 0)
  assert.equal(claims.every((claim) => project.materials.some((material) => material.id === claim.materialId) && (!claim.chunkId || ours.has(claim.chunkId))), true)

  // The text and the vectors are the bundle's.
  const bundled = course.materials.flatMap((material) => material.chunks).map((chunk) => chunk.chunkText)
  assert.deepEqual(project.materials.flatMap((material) => material.materialChunks).map((chunk) => chunk.chunkText).sort(), [...bundled].sort())
  const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM material_chunks c JOIN materials m ON m.id = c.material_id WHERE m.project_id = ${project.id} AND c.chunk_embedding IS NOT NULL`
  assert.equal(n, manifest.counts.chunks)

  // The files are the account's own, under the course's folder, and the bundle's are untouched.
  for (const material of project.materials) {
    assert.ok(material.gcsPath.startsWith(`local://${user.id}/${project.id}/materials/${material.id}/`), material.gcsPath)
    assert.ok(await m.files.openStoredFile(material.gcsPath))
  }

  // Nothing waits for a job: no job exists, the files read as ready, the course reads as set up, and the warm-up opens.
  assert.equal(await prisma.processingJob.count({ where: { userId: user.id } }), 0)
  const list = await m.courses.listCourses(user.id)
  assert.equal(list.length, 1)
  assert.equal(list[0].setup.mode, 'active')
  const materials = await m.course.getMaterialsData(user.id, project.id)
  assert.deepEqual(materials.materials.map((row) => [row.status, row.job]), course.materials.map(() => ['ready', null]))
  const shell = await m.courses.getCourseShell(user.id, project.id)
  assert.equal(shell?.credit?.licence, manifest.credit.licence)
  const warmup = await m.warmup.startWarmup({ userId: user.id, topicId: project.topics[0].id })
  assert.equal(warmup.status, 'asking')
  assert.equal(await prisma.processingJob.count({ where: { userId: user.id } }), 0)
})

test('asking twice gives the one course; another account gets its own; two requests at once make one', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const first = await newUser('b1')
  const other = await newUser('b2')
  const racer = await newUser('b3')

  const once = await m.copy.addSampleCourse(first, { bundleDir: FIXTURE })
  const twice = await m.copy.addSampleCourse(first, { bundleDir: FIXTURE })
  assert.deepEqual([twice.projectId, twice.created], [once.projectId, false])
  assert.equal(await prisma.project.count({ where: { userId: first.id } }), 1)
  assert.equal(readdirSync(path.join(uploads, first.id)).length, 1)

  const theirs = await m.copy.addSampleCourse(other, { bundleDir: FIXTURE })
  assert.equal(theirs.created, true)
  assert.notEqual(theirs.projectId, once.projectId)
  const topicOwners = await prisma.topic.findMany({ where: { id: { in: (await prisma.topic.findMany({ where: { projectId: theirs.projectId }, select: { id: true } })).map((row) => row.id) } }, select: { project: { select: { userId: true } } } })
  assert.equal(topicOwners.every((row) => row.project.userId === other.id), true)
  assert.equal(await prisma.project.count({ where: { userId: first.id } }), 1)

  // Two taps at the same moment: the lock lets one through, the other opens it and its files are removed again.
  const [x, y] = await Promise.all([m.copy.addSampleCourse(racer, { bundleDir: FIXTURE }), m.copy.addSampleCourse(racer, { bundleDir: FIXTURE })])
  assert.equal(x.projectId, y.projectId)
  assert.deepEqual([x.created, y.created].sort(), [false, true])
  assert.equal(await prisma.project.count({ where: { userId: racer.id } }), 1)
  assert.equal(readdirSync(path.join(uploads, racer.id)).length, 1)
})

test('a full account is refused like a new course, before any file is written', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const user = await newUser('c')
  await prisma.project.create({ data: { userId: user.id, name: 'One already' } })
  process.env.QUOTA_COURSES = '1'
  try {
    await assert.rejects(m.copy.addSampleCourse(user, { bundleDir: FIXTURE }), m.quota.QuotaExceededError)
  } finally {
    delete process.env.QUOTA_COURSES
  }
  assert.equal(existsSync(path.join(uploads, user.id)), false)
  assert.equal(await prisma.project.count({ where: { userId: user.id } }), 1)
})

test('deleting the copied course, a file of it, or the account removes its stored files and leaves the bundle’s', async (t) => {
  if (!available) return t.skip('no migrated test database')
  // The fixture has no figure; this copy of it has one, so a figure image is part of what is deleted.
  const withFigure = path.join(scratch, 'with-figure')
  cpSync(FIXTURE, withFigure, { recursive: true })
  const courseJson = JSON.parse(readFileSync(path.join(withFigure, 'course.json'), 'utf8')) as import('./bundle').BundleCourse
  mkdirSync(path.join(withFigure, 'files/m1/figures'), { recursive: true })
  writeFileSync(path.join(withFigure, 'files/m1/figures/p1-1.png'), PNG)
  courseJson.materials[0].figures.push({ id: '11111111-2222-4333-8444-555555555555', key: 'p1-1', page: 1, caption: 'A tree', mime: 'image/png', width: 1, height: 1, sizeBytes: PNG.length, file: 'files/m1/figures/p1-1.png' })
  writeFileSync(path.join(withFigure, 'course.json'), JSON.stringify(courseJson))
  const bundleFiles = () => readdirSync(path.join(withFigure, 'files'), { recursive: true }).length

  const user = await newUser('d')
  const { projectId } = await m.copy.addSampleCourse(user, { bundleDir: withFigure })
  const materials = await prisma.material.findMany({ where: { projectId }, orderBy: { uploadPosition: 'asc' }, include: { figures: true } })
  const figurePath = materials[0].figures[0].storagePath
  assert.ok(await m.files.openStoredFile(figurePath), 'the figure image is stored')
  assert.ok(figurePath.startsWith(`local://${user.id}/${projectId}/materials/${materials[0].id}/figures/`))

  // One file of the course: its stored file and its figure image are queued and removed.
  const removed = await prisma.$transaction((tx) => m.refs.deleteMaterial(tx, materials[0]))
  await m.queued.deleteQueuedFilesNow(removed)
  assert.equal(await m.files.openStoredFile(materials[0].gcsPath), null)
  assert.equal(await m.files.openStoredFile(figurePath), null)
  assert.ok(await m.files.openStoredFile(materials[1].gcsPath))

  // The course.
  const gone = await prisma.$transaction((tx) => m.refs.deleteCourse(tx, { id: projectId, userId: user.id }))
  await m.queued.deleteQueuedFilesNow(gone)
  assert.equal(existsSync(path.join(uploads, user.id, projectId)), false)

  // The account, with a fresh copy.
  const again = await m.copy.addSampleCourse(user, { bundleDir: withFigure })
  assert.equal(again.created, true, 'a deleted sample can be added again')
  await m.files.deleteUserFiles(user.id)
  await prisma.user.delete({ where: { id: user.id } })
  assert.equal(existsSync(path.join(uploads, user.id)), false)
  assert.equal(await prisma.project.count({ where: { sampleKey: 'test-course', userId: user.id } }), 0)
  assert.equal(bundleFiles(), readdirSync(path.join(withFigure, 'files'), { recursive: true }).length)
  assert.ok(existsSync(path.join(withFigure, 'files/m1/algorithms.pdf')))
})

test('export then copy gives the same topics, contents and chunk texts', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const user = await newUser('e')
  const { projectId } = await m.copy.addSampleCourse(user, { bundleDir: FIXTURE })
  const { manifest } = await bundle()

  const out = path.join(scratch, 'exported')
  const report = await m.exporter.exportSampleCourse(prisma, { projectId, outDir: out, id: manifest.id, credit: manifest.credit })
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.manifest.counts, manifest.counts)

  const second = await newUser('e2')
  const copied = await m.copy.addSampleCourse(second, { bundleDir: out })
  const read = async (id: string) => {
    const project = await prisma.project.findUniqueOrThrow({
      where: { id },
      include: {
        topics: { orderBy: { orderIndex: 'asc' }, include: { content: { orderBy: { contentType: 'asc' } }, topicQuizzes: { orderBy: [{ kind: 'asc' }] }, concepts: { orderBy: { orderIndex: 'asc' } } } },
        materials: { orderBy: { uploadPosition: 'asc' }, include: { materialChunks: { orderBy: { chunkIndex: 'asc' } } } },
      },
    })
    // Ids differ between copies by design; everything else is compared with them blanked.
    const blank = (value: unknown) => JSON.stringify(value).replace(UUID, '<id>')
    return {
      topics: project.topics.map((topic) => ({
        name: topic.name,
        objectives: topic.objectives,
        content: topic.content.map((row) => [row.contentType, blank(row.contentData)]),
        quizzes: topic.topicQuizzes.map((quiz) => [quiz.kind, blank(quiz.questions)]),
        concepts: topic.concepts.map((concept) => concept.name),
      })),
      chunks: project.materials.map((material) => [material.filename, material.materialChunks.map((chunk) => chunk.chunkText)]),
    }
  }
  assert.deepEqual(await read(copied.projectId), await read(projectId))
})

test('the route copies once for the signed-in student and says so on a second request', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const session = await import('@/lib/auth/get-session')
  const { POST } = await import('@/app/api/sample-course/route')
  const user = await newUser('f')
  process.env.SAMPLE_COURSE_DIR = FIXTURE
  try {
    session.setTestSession({ user: { id: user.id, email: 'f@example.com', name: null } })
    const first = await POST()
    const body = (await first.json()) as { projectId: string; created: boolean }
    assert.equal(first.status, 200)
    assert.equal(body.created, true)
    const second = (await (await POST()).json()) as { projectId: string; created: boolean }
    assert.deepEqual(second, { projectId: body.projectId, created: false })

    process.env.SAMPLE_COURSE_DIR = path.join(scratch, 'nothing-here')
    assert.equal((await POST()).status, 404)
  } finally {
    delete process.env.SAMPLE_COURSE_DIR
    session.setTestSession(null)
  }
})
