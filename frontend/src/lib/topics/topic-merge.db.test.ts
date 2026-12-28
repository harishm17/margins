/**
 * Merging and deleting topics keep the student's work (finding 78). Against a migrated Postgres (DATABASE_URL); skipped without one.
 *
 * Topic A has a margin note, a recall attempt, practice progress, an unsent draft, a reader tutor state and an idea with memory
 * and evidence; it is merged into B. Topic C has a note and a tutor state; it is deleted.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Prisma } from '@prisma/client'
import { NextRequest } from 'next/server'

type Prisma = typeof import('@/lib/db/prisma').prisma

let prisma: Prisma
let available = false
let userId = ''
let uploads = ''
const ids = {} as Record<'project' | 'a' | 'b' | 'c' | 'concept' | 'chunk' | 'content', string>
const due = new Date('2027-01-15T00:00:00Z')

before(async () => {
  uploads = mkdtempSync(path.join(tmpdir(), 'margins-topic-uploads-'))
  process.env.LOCAL_UPLOADS_DIR = uploads
  ;({ prisma } = await import('@/lib/db/prisma'))
  available = await prisma.$queryRaw`SELECT 1 FROM evidence_events LIMIT 1`.then(() => true, () => false)
  if (!available) return
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const user = await prisma.user.create({ data: { email: `merge-${stamp}@example.com` } })
  userId = user.id
  const project = await prisma.project.create({ data: { userId, name: 'Merge course' } })
  const material = await prisma.material.create({ data: { projectId: project.id, category: 'lecture_notes', filename: 'm.pdf', gcsPath: `x/m-${stamp}.pdf`, sizeBytes: BigInt(10) } })
  const chunk = await prisma.materialChunk.create({ data: { materialId: material.id, chunkText: 'The mean is the sum over the count.', chunkIndex: 0 } })
  const topic = (name: string, orderIndex: number) =>
    prisma.topic.create({ data: { projectId: project.id, name, orderIndex, userConfirmed: true, evidenceBackfilledAt: new Date() } })
  const [a, b, c] = [await topic('A', 0), await topic('B', 1), await topic('C', 2)]
  const concept = await prisma.concept.create({ data: { projectId: project.id, topicId: a.id, name: 'Mean', summary: 's', kind: 'concept', orderIndex: 0 } })
  const content = await prisma.topicContent.create({ data: { topicId: a.id, contentType: 'interactive_examples', contentData: {} } })
  Object.assign(ids, { project: project.id, a: a.id, b: b.id, c: c.id, concept: concept.id, chunk: chunk.id, content: content.id })

  const note = (topicId: string, text: string) =>
    prisma.marginNote.create({ data: { userId, projectId: project.id, topicId, materialId: material.id, chunkId: chunk.id, quote: chunk.chunkText, kind: 'note', text } })
  await note(a.id, 'note on A')
  await note(c.id, 'note on C')
  await prisma.recallAttempt.create({ data: { userId, topicId: a.id, kind: 'recall', promptText: 'p', answerText: 'x', mode: 'text', result: {} } })
  await prisma.practiceProgress.create({ data: { userId, topicId: a.id, contentId: content.id, problemIndex: 0, problemTitle: 'T', stepsTotal: 2, stepsSolved: 1 } })
  await prisma.studyDraft.create({
    data: { userId, projectId: project.id, topicId: a.id, surface: 'recall', scopeKey: `${a.id}:card`, payload: { text: 'unsent', voice: false }, expiresAt: new Date(Date.now() + 86_400_000) },
  })
  // The target's own draft for the same card was cleared: that must not cost the source's text.
  await prisma.studyDraft.create({
    data: { userId, projectId: project.id, topicId: b.id, surface: 'recall', scopeKey: `${b.id}:card`, payload: Prisma.JsonNull, version: 5, expiresAt: new Date(Date.now() + 86_400_000) },
  })
  await prisma.tutorState.create({ data: { userId, scope: 'reader', scopeKey: `${a.id}:${chunk.id}` } })
  await prisma.tutorState.create({ data: { userId, scope: 'reader', scopeKey: `${c.id}:${chunk.id}` } })
  await prisma.conceptMemory.create({ data: { userId, projectId: project.id, topicId: a.id, conceptId: concept.id, dueAt: due, lastReviewAt: new Date('2027-01-08T00:00:00Z'), stability: 7 } })
  await prisma.evidenceEvent.create({
    data: { userId, projectId: project.id, topicId: a.id, conceptId: concept.id, itemKey: 'k', source: 'quiz', score: 1, assistance: 0, weight: 1, role: 'primary', gradedBy: 'rule', sessionKey: 's' },
  })
  const { setTestSession } = await import('@/lib/auth/get-session')
  setTestSession({ user: { id: userId, email: user.email, name: null } })
})

after(async () => {
  rmSync(uploads, { recursive: true, force: true })
  if (!prisma) return
  if (available && userId) await prisma.user.deleteMany({ where: { id: userId } })
  await prisma.$disconnect()
})

const dbTest = (name: string, run: () => Promise<void>) =>
  test(name, async (t) => {
    if (!available) return t.skip('no migrated test database')
    await run()
  })

dbTest('merging a topic keeps notes, recall, practice, drafts and the idea with its mastery and review date (78)', async () => {
  const { POST } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const response = await POST(
    new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ sourceTopicId: ids.a, targetTopicId: ids.b }), headers: { 'content-type': 'application/json' } }),
    { params: Promise.resolve({ projectId: ids.project }) }
  )
  assert.equal(response.status, 200)
  assert.equal(await prisma.topic.count({ where: { id: ids.a } }), 0)

  assert.deepEqual((await prisma.marginNote.findMany({ where: { userId, text: 'note on A' } })).map((n) => n.topicId), [ids.b])
  assert.equal(await prisma.recallAttempt.count({ where: { topicId: ids.b } }), 1)
  assert.equal(await prisma.practiceProgress.count({ where: { topicId: ids.b } }), 1)
  const draft = await prisma.studyDraft.findFirstOrThrow({ where: { userId } })
  assert.equal(draft.topicId, ids.b)
  assert.equal(draft.scopeKey, `${ids.b}:card`)
  assert.deepEqual([draft.payload, draft.version], [{ text: 'unsent', voice: false }, 6])
  assert.equal(await prisma.tutorState.count({ where: { userId, scopeKey: `${ids.b}:${ids.chunk}` } }), 1)

  // The idea keeps its id, so its memory (the review date) and evidence are still there, under the target.
  const concept = await prisma.concept.findUniqueOrThrow({ where: { id: ids.concept } })
  assert.equal(concept.topicId, ids.b)
  const memory = await prisma.conceptMemory.findFirstOrThrow({ where: { userId, conceptId: ids.concept } })
  assert.equal(memory.topicId, ids.b)
  assert.equal(memory.dueAt?.toISOString(), due.toISOString())
  assert.equal(await prisma.evidenceEvent.count({ where: { topicId: ids.b } }), 1)
  // The target's schedule is worked out again from the moved idea.
  const schedule = await prisma.reviewSchedule.findFirstOrThrow({ where: { userId, topicId: ids.b } })
  assert.equal(schedule.dueAt.toISOString(), due.toISOString())
})

// A merge moved the session's list of topics and left the merged topic's id on the questions inside the row, so a review question could
// never be answered: each try paid for the grade and then failed on the topic that was not there (review of PR 143). A merge now
// rewrites them, and the migration does the rows that were left before.
dbTest('the questions of stored sessions name the topic theirs was merged into, for new merges and for old ones', async () => {
  const { POST } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const topic = (name: string, orderIndex: number) => prisma.topic.create({ data: { projectId: ids.project, name, orderIndex, userConfirmed: true } })
  const [from, into, other] = [await topic('F', 11), await topic('G', 12), await topic('H', 13)]
  const idea = (topicId: string) => prisma.concept.create({ data: { projectId: ids.project, topicId, name: `Idea of ${topicId}`, summary: 's', kind: 'concept', orderIndex: 0 } })
  const [moved, own] = [await idea(from.id), await idea(other.id)]
  const deleted = 'a-deleted-topic'
  const sessions = (old: string) => ({
    review: {
      userId, projectId: ids.project, kind: 'review', topicIds: [other.id, into.id], answers: {},
      items: [[old, moved.id], [other.id, own.id], [deleted, 'its-idea']].map(([topicId, conceptId], n) => ({ itemKey: `k${n}`, topicId, conceptIds: [conceptId], phase: 'main', question: { question_text: `Not an id: ${old}` } })),
      results: { graded: {}, pending: [{ jobId: 'j', topicId: old }], scope: { topicId: old, topicIds: [old, other.id] } },
    },
    voice: { userId, projectId: ids.project, topicId: into.id, questionSet: [{ question_text: 'q', topic_id: old, concept_ids: [moved.id] }] },
  })
  const store = async (old: string) => {
    const { review, voice } = sessions(old)
    return { review: (await prisma.itemSession.create({ data: review })).id, voice: (await prisma.voiceDrillSession.create({ data: voice })).id }
  }
  const check = async (stored: Awaited<ReturnType<typeof store>>, name: string) => {
    const review = await prisma.itemSession.findUniqueOrThrow({ where: { id: stored.review } })
    assert.deepEqual((review.items as { topicId: string }[]).map((item) => item.topicId), [into.id, other.id, deleted], name)
    assert.deepEqual(review.results, { graded: {}, pending: [{ jobId: 'j', topicId: into.id }], scope: { topicId: into.id, topicIds: [into.id, other.id] } }, name)
    const voice = await prisma.voiceDrillSession.findUniqueOrThrow({ where: { id: stored.voice } })
    assert.equal((voice.questionSet as { topic_id: string }[])[0].topic_id, into.id, name)
  }

  const open = await store(from.id)
  const response = await POST(
    new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ sourceTopicId: from.id, targetTopicId: into.id }), headers: { 'content-type': 'application/json' } }),
    { params: Promise.resolve({ projectId: ids.project }) }
  )
  assert.equal(response.status, 200)
  await check(open, 'merge')

  const before = await store(from.id)
  const migration = readFileSync(path.join(process.cwd(), 'prisma/migrations/20261228190000_merged_topic_ids/migration.sql'), 'utf8')
  for (const run of ['migration', 'migration, again']) {
    await prisma.$executeRawUnsafe(migration)
    await check(before, run)
  }
})

dbTest('merging a topic whose history was not converted yet into a converted one leaves the target to be converted again', async () => {
  // Review of PR 1.6: the moved quizzes and practice were never replayed, because conversion only runs for an unconverted topic.
  const { POST } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const source = await prisma.topic.create({ data: { projectId: ids.project, name: 'D', orderIndex: 9, userConfirmed: true } })
  const target = await prisma.topic.create({ data: { projectId: ids.project, name: 'E', orderIndex: 10, userConfirmed: true, evidenceBackfilledAt: new Date() } })
  await prisma.concept.create({ data: { projectId: ids.project, topicId: source.id, name: 'Median', summary: 's', kind: 'concept', orderIndex: 0 } })
  const response = await POST(
    new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ sourceTopicId: source.id, targetTopicId: target.id }), headers: { 'content-type': 'application/json' } }),
    { params: Promise.resolve({ projectId: ids.project }) }
  )
  assert.equal(response.status, 200)
  assert.equal((await prisma.topic.findUniqueOrThrow({ where: { id: target.id } })).evidenceBackfilledAt, null)
})

// A move wrote the topics in course order while a past exam's map took them in id order, so Postgres could end either one: the
// student's change, or a plan that was already paid for. Deleting a unit or a course had the same fault against a plan and
// against a job that finishes a replaced file (review of PR 133).
dbTest('writes to a course take its rows in one order: each waits for the first with none of the later ones in its hands', async () => {
  const { POST } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const { PATCH } = await import('@/app/api/topics/[topicId]/route')
  const { DELETE: deleteUnit } = await import('@/app/api/units/[unitId]/route')
  const { DELETE: deleteCourse } = await import('@/app/api/projects/[projectId]/route')
  const { deleteUserAccount } = await import('@/server/account')
  const request = (method: string, body?: object) =>
    new NextRequest('http://localhost/x', { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const courseOf = async (owner: string) => {
    const project = await prisma.project.create({ data: { userId: owner, name: 'Lock course' } })
    const topics = [0, 1, 2, 3].map((n) => `${project.id}-${n}`)
    // Course order is the other way round, and each change reaches the first topic last.
    for (const [n, id] of topics.entries()) await prisma.topic.create({ data: { id, projectId: project.id, name: `T${n}`, orderIndex: 3 - n, userConfirmed: true } })
    const unit = await prisma.unit.create({ data: { projectId: project.id, title: 'Empty', orderIndex: 0 } })
    await prisma.material.create({ data: { projectId: project.id, category: 'lecture_notes', filename: 'm.pdf', gcsPath: `x/${project.id}.pdf`, sizeBytes: BigInt(10) } })
    const job = await prisma.processingJob.create({ data: { userId: owner, projectId: project.id, jobType: 'chunk_material', status: 'completed', inputData: {} } })
    return { id: project.id, topics, unit: unit.id, job: job.id }
  }
  const other = await prisma.user.create({ data: { email: `leaves-${Date.now()}@example.com` } })
  const [mine, theirs] = [await courseOf(userId), await courseOf(other.id)]
  const course = { params: Promise.resolve({ projectId: mine.id }) }

  // What another write holds, the change that has to wait for it, and what that write takes next.
  type Course = typeof mine
  const cases: [name: string, course: Course, held: 'topics' | 'processing_jobs', next: 'topics' | 'units' | 'materials', change: () => Promise<unknown>][] = [
    ['move', mine, 'topics', 'topics', () => PATCH(request('PATCH', { orderIndex: 3 }), { params: Promise.resolve({ topicId: mine.topics[3] }) })],
    ['merge', mine, 'topics', 'topics', () => POST(request('POST', { sourceTopicId: mine.topics[2], targetTopicId: mine.topics[1] }), course)],
    ['unit delete', mine, 'topics', 'units', () => deleteUnit(request('DELETE'), { params: Promise.resolve({ unitId: mine.unit }) })],
    ['course delete', mine, 'processing_jobs', 'materials', () => deleteCourse(request('DELETE'), course)],
    ['account delete', theirs, 'processing_jobs', 'materials', () => deleteUserAccount(other.id)],
  ]
  for (const [name, { id, topics, job }, held, next, change] of cases) {
    let answer: Promise<unknown> | undefined
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT id FROM ${held} WHERE id = $1 FOR NO KEY UPDATE`, held === 'topics' ? topics[0] : job)
        let done = false
        answer = change().finally(() => (done = true))
        for (let waiting = false; !waiting; ) {
          assert.equal(done, false, `the ${name} did not wait`)
          await new Promise((resolve) => setTimeout(resolve, 20))
          ;[{ waiting }] = await tx.$queryRaw<[{ waiting: boolean }]>`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`
        }
        const free = await tx.$queryRawUnsafe<unknown[]>(`SELECT id FROM ${next} WHERE project_id = $1 ORDER BY id FOR NO KEY UPDATE NOWAIT`, id)
        assert.ok(free.length > 0, `${name}: nothing left to take`)
      },
      { timeout: 15_000 }
    ).catch((error) => assert.fail(`${name}: ${error.message}`))
    const result = await answer!
    if (result instanceof Response) assert.equal(result.status, 200, name)
  }
  assert.equal(await prisma.project.count({ where: { id: { in: [mine.id, theirs.id] } } }), 0)
  assert.equal(await prisma.user.count({ where: { id: other.id } }), 0)
})

dbTest('a merge, a topic delete and a file delete that Postgres ends in a deadlock are done again, not answered as failed', async () => {
  // They also touch rows the one order does not cover, such as notes (review of PR 133, round 5).
  const { POST: merge } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const { DELETE: deleteTopic } = await import('@/app/api/topics/[topicId]/route')
  const { DELETE: deleteFile } = await import('@/app/api/materials/[materialId]/route')
  const project = await prisma.project.create({ data: { userId, name: 'Deadlock course' } })
  const topic = (name: string, orderIndex: number) => prisma.topic.create({ data: { projectId: project.id, name, orderIndex, userConfirmed: true } })
  const [source, target, removed] = [await topic('Source', 0), await topic('Target', 1), await topic('Removed', 2)]
  const file = await prisma.material.create({ data: { projectId: project.id, category: 'lecture_notes', filename: 'd.pdf', gcsPath: `x/d-${project.id}.pdf`, sizeBytes: BigInt(10) } })
  const note = (at: { topicId?: string; materialId?: string }) =>
    prisma.marginNote.create({ data: { userId, projectId: project.id, chunkId: 'gone', quote: 'q', kind: 'note', text: 't', ...at } })
  const request = (method: string, body?: object) =>
    new NextRequest('http://localhost/x', { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } })

  // The change takes the topics and then waits for the note; the other write holds the note and then asks for the topic.
  const cases: [name: string, noteId: string, change: () => Promise<Response>][] = [
    ['merge', (await note({ topicId: source.id })).id, () => merge(request('POST', { sourceTopicId: source.id, targetTopicId: target.id }), { params: Promise.resolve({ projectId: project.id }) })],
    ['topic delete', (await note({ topicId: removed.id })).id, () => deleteTopic(request('DELETE'), { params: Promise.resolve({ topicId: removed.id }) })],
    ['file delete', (await note({ materialId: file.id })).id, () => deleteFile(request('DELETE'), { params: Promise.resolve({ materialId: file.id }) })],
  ]
  for (const [name, noteId, change] of cases) {
    let answer: Promise<Response> | undefined
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM margin_notes WHERE id = ${noteId} FOR UPDATE`
        let done = false
        answer = change().finally(() => (done = true))
        for (let waiting = false; !waiting; ) {
          assert.equal(done, false, `the ${name} did not wait`)
          await new Promise((resolve) => setTimeout(resolve, 20))
          ;[{ waiting }] = await tx.$queryRaw<[{ waiting: boolean }]>`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`
        }
        // Postgres ends the one that has waited longest, which is the change.
        await tx.$executeRaw`SELECT id FROM topics WHERE id = ${target.id} FOR NO KEY UPDATE`
      },
      { timeout: 15_000 }
    )
    assert.equal((await answer!).status, 200, name)
  }
  assert.equal(await prisma.topic.count({ where: { projectId: project.id } }), 1)
  assert.equal(await prisma.material.count({ where: { id: file.id } }), 0)
})

dbTest('deleting a topic keeps its notes under no topic and clears its tutor states (78)', async () => {
  const { DELETE } = await import('@/app/api/topics/[topicId]/route')
  const response = await DELETE(new NextRequest('http://localhost/x', { method: 'DELETE' }), { params: Promise.resolve({ topicId: ids.c }) })
  assert.equal(response.status, 200)
  const note = await prisma.marginNote.findFirstOrThrow({ where: { userId, text: 'note on C' } })
  assert.equal(note.topicId, null)
  assert.equal(note.projectId, ids.project)
  assert.equal(note.quote, 'The mean is the sum over the count.')
  assert.equal(await prisma.tutorState.count({ where: { userId, scopeKey: { startsWith: `${ids.c}:` } } }), 0)

  // It is listed for the course, and only its owner can delete it.
  const { getRemovedTopicNotes } = await import('@/server/queries/course')
  assert.deepEqual((await getRemovedTopicNotes(userId, ids.project)).map((n) => n.text), ['note on C'])
  const { DELETE: removeNote } = await import('@/app/api/projects/[projectId]/removed-topic-notes/route')
  const call = (id: string) => removeNote(new NextRequest(`http://localhost/x?id=${id}`, { method: 'DELETE' }), { params: Promise.resolve({ projectId: ids.project }) })
  assert.equal((await call(note.id)).status, 200)
  assert.equal(await prisma.marginNote.count({ where: { id: note.id } }), 0)
  assert.equal((await call(note.id)).status, 404)
})
