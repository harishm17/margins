/**
 * What the student changes while an answer is being graded or explained does not cost them the result (review of PR 143).
 * Bugs: after a merge, a delete or a new extraction during the call, the write failed on a foreign key (P2003), the student got an
 * error, and the grade that was paid for was thrown away. Against a migrated Postgres (DATABASE_URL); the AI is a stub.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NextRequest } from 'next/server'

let prisma: typeof import('@/lib/db/prisma').prisma
let available = false
let uploads = ''
const userIds: string[] = []
const realFetch = globalThis.fetch
/** Runs once, while the next grading call is in flight. */
let during: (() => Promise<void>) | null = null
const whileItRuns = async () => {
  const run = during
  during = null
  await run?.()
}

before(async () => {
  uploads = mkdtempSync(path.join(tmpdir(), 'margins-grading-uploads-'))
  process.env.LOCAL_UPLOADS_DIR = uploads
  ;({ prisma } = await import('@/lib/db/prisma'))
  available = await prisma.$queryRaw`SELECT 1 FROM item_sessions LIMIT 1`.then(() => true, () => false)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/status/ai')) return Response.json({ available: true })
    if (!url.includes('/grade/quiz')) return realFetch(input, init)
    await whileItRuns()
    const questions = JSON.parse(String(init?.body)).questions as { question_type: string }[]
    const graded = questions.map((q, i) => ({ question_index: i, question_type: q.question_type, points_possible: 1, points_earned: 1, is_correct: true, feedback: 'Right.', needs_review: false }))
    return Response.json({ graded_questions: graded, total_points: graded.length, earned_points: graded.length, overall_score: 100, needs_review: false })
  }) as typeof fetch
})

after(async () => {
  globalThis.fetch = realFetch
  rmSync(uploads, { recursive: true, force: true })
  if (!prisma) return
  if (available) await prisma.user.deleteMany({ where: { id: { in: userIds } } })
  await prisma.$disconnect()
})

const request = (method: string, body?: object) => new NextRequest('http://localhost/x', { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } })

/** A topic with one idea (a claim on the one passage of its file), a quiz, a warm-up, a review and a voice session, and an empty topic beside it. */
async function world() {
  const user = await prisma.user.create({ data: { email: `cwg-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com` } })
  userIds.push(user.id)
  const { setTestSession } = await import('@/lib/auth/get-session')
  setTestSession({ user: { id: user.id, email: user.email, name: null } })
  const project = await prisma.project.create({ data: { userId: user.id, name: 'P' } })
  const topic = (name: string, orderIndex: number) => prisma.topic.create({ data: { projectId: project.id, name, orderIndex, userConfirmed: true } })
  const [source, target] = [await topic('Collisions', 0), await topic('Hash tables', 1)]
  const file = await prisma.material.create({ data: { projectId: project.id, category: 'lecture_notes', filename: 'n.pdf', gcsPath: `x/${project.id}.pdf`, sizeBytes: BigInt(1), validationStatus: 'valid' } })
  const chunk = await prisma.materialChunk.create({ data: { materialId: file.id, chunkText: 'Two keys in one bucket collide.', chunkIndex: 0, pageStart: 1, pageEnd: 1 } })
  const concept = await prisma.concept.create({ data: { projectId: project.id, topicId: source.id, name: 'Collision', summary: 's', kind: 'concept', orderIndex: 0 } })
  await prisma.conceptClaim.create({ data: { conceptId: concept.id, text: 'Two keys collide.', quote: 'Two keys', materialId: file.id, chunkId: chunk.id, pageStart: 1, orderIndex: 0 } })
  const question = { question_type: 'short_answer', question_text: 'What is a collision?', sample_answer: 'Two keys in one bucket.', key_points: ['two keys'], points: 1, difficulty: 'medium', concept_ids: [concept.id], topic_id: source.id }
  const quiz = await prisma.topicQuiz.create({ data: { topicId: source.id, kind: 'standard', questions: [question] } })
  const choice = { ...question, question_type: 'true_false', question_text: 'Two keys in one bucket collide.', correct_answer: 'true' }
  await prisma.topicQuiz.create({ data: { topicId: source.id, kind: 'warmup', questions: [choice] } })
  const own = { userId: user.id, projectId: project.id }
  const review = await prisma.itemSession.create({
    data: {
      ...own, kind: 'review', topicIds: [source.id], answers: {},
      items: [{ itemKey: `quiz:${quiz.id}:0`, topicId: source.id, conceptIds: [concept.id], phase: 'main', question }],
      results: { graded: {}, pending: [], scope: { topicId: source.id, topicIds: [source.id] }, retestsBuilt: true },
    },
  })
  const voice = await prisma.voiceDrillSession.create({ data: { ...own, topicId: source.id, questionSet: [question] } })
  return { userId: user.id, projectId: project.id, source: source.id, target: target.id, file: file.id, chunk: chunk.id, concept: concept.id, quiz: quiz.id, review: review.id, voice: voice.id }
}
type World = Awaited<ReturnType<typeof world>>

const merge = async (w: World) => {
  const { POST } = await import('@/app/api/projects/[projectId]/topics/merge/route')
  const response = await POST(request('POST', { sourceTopicId: w.source, targetTopicId: w.target }), { params: Promise.resolve({ projectId: w.projectId }) })
  assert.equal(response.status, 200)
}
const deleteTopic = async (w: World) => {
  const { DELETE } = await import('@/app/api/topics/[topicId]/route')
  assert.equal((await DELETE(request('DELETE'), { params: Promise.resolve({ topicId: w.source }) })).status, 200)
}
const deleteFile = async (w: World) => {
  const { DELETE } = await import('@/app/api/materials/[materialId]/route')
  assert.equal((await DELETE(request('DELETE'), { params: Promise.resolve({ materialId: w.file }) })).status, 200)
}
/** A new extraction replaces the topic's ideas (store_concepts in the AI service). */
const extractAgain = async (w: World) => void (await prisma.concept.deleteMany({ where: { topicId: w.source } }))

const base = (w: World) => ({ userId: w.userId, topicId: w.source, timeZone: 'UTC' })

/** One surface: sends an answer, and says whether the student got the result and which topic (null: none) it was stored on; undefined when nothing was stored. */
type Surface = (w: World) => Promise<{ shown: boolean; storedOn: string | null | undefined }>

const surfaces: Record<string, Surface> = {
  recall: async (w) => {
    const { submitRecall } = await import('@/lib/learning/recall-server')
    const result = await submitRecall({ ...base(w), kind: 'recall', answer: 'Two keys that share a bucket.', abandoned: false, inputMode: 'text' }, async (asked) => {
      await whileItRuns()
      return { status: 'graded', confidence: 0.9, verdicts: asked.claims.map((claim) => ({ claim_id: claim.id, verdict: 'covered', student_quote: 'Two keys' })) }
    })
    const attempt = await prisma.recallAttempt.findFirst({ where: { userId: w.userId } })
    if (attempt) assert.ok((await prisma.topicProgress.findFirst({ where: { userId: w.userId, topicId: attempt.topicId } }))?.recallAt)
    return { shown: result.status === 'graded', storedOn: attempt?.topicId }
  },
  'explain this': async (w) => {
    const { explainPassage } = await import('@/lib/reader/reader-server')
    const result = await explainPassage({ ...base(w), chunkId: w.chunk, take: 'two keys, one place', cantParse: false }, async () => {
      await whileItRuns()
      return { reply: 'They collide.', check_question: 'Where?' }
    })
    const note = await prisma.marginNote.findFirst({ where: { userId: w.userId } })
    // The rung the reply used is counted on the topic the note is on.
    if (note?.topicId) assert.equal(await prisma.tutorState.count({ where: { userId: w.userId, scopeKey: `${note.topicId}:${w.chunk}` } }), 1)
    return { shown: result.status === 'ok' && result.note.reply?.reply === 'They collide.', storedOn: note?.topicId }
  },
  'reader check': async (w) => {
    const { answerReaderCheck } = await import('@/lib/reader/reader-server')
    const asked = await prisma.marginNote.create({
      data: { userId: w.userId, projectId: w.projectId, topicId: w.source, materialId: w.file, chunkId: w.chunk, kind: 'question', text: 'a take', reply: { reply: 'r', checkQuestion: 'Where?' } },
    })
    const result = await answerReaderCheck(w.userId, w.source, { noteId: asked.id, answer: 'in the bucket', timeZone: 'UTC' }, async () => {
      await whileItRuns()
      return { verdict: 'right', reply: 'Right.', follow_up_question: '', from_fallback: false }
    })
    return { shown: result.status === 'ok' && result.verdict === 'right', storedOn: (await prisma.marginNote.findFirst({ where: { userId: w.userId, kind: 'answer' } }))?.topicId }
  },
  quiz: async (w) => {
    const { POST } = await import('@/app/api/topics/[topicId]/quiz-attempts/route')
    const response = await POST(request('POST', { quizSetId: w.quiz, answers: { '0': 'Two keys in one bucket.' } }), { params: Promise.resolve({ topicId: w.source }) })
    if (response.status !== 200) assert.equal(response.status, 404)
    return { shown: response.status === 200, storedOn: (await prisma.quizAttempt.findFirst({ where: { userId: w.userId } }))?.topicId }
  },
  'warm-up': async (w) => {
    const { startWarmup, answerWarmup } = await import('@/lib/learning/warmup-session')
    const open = await startWarmup(base(w))
    assert.ok(open.status === 'asking')
    const result = await answerWarmup({ ...base(w), sessionId: open.sessionId, index: open.index, answer: { answer: 'true' } })
    const progress = await prisma.topicProgress.findFirst({ where: { userId: w.userId, warmupAt: { not: null } } })
    return { shown: result.status === 'ok' && result.state.status === 'done', storedOn: progress ? progress.topicId : null }
  },
  review: async (w) => {
    const { answerItem } = await import('@/lib/learning/review-session')
    const result = await answerItem({ userId: w.userId, sessionId: w.review, index: 0, answer: { answer: 'Two keys in one bucket.' }, timeZone: 'UTC' })
    const row = await prisma.itemSession.findUniqueOrThrow({ where: { id: w.review } })
    const [item] = row.items as { topicId: string }[]
    return { shown: result.status === 'ok' && result.view.answered['0']?.correct === true, storedOn: (await prisma.topic.count({ where: { id: item.topicId } })) ? item.topicId : null }
  },
  voice: async (w) => {
    const { executeVoiceTool } = await import('@/lib/voice/tools')
    const { beginVoiceTurn } = await import('@/lib/voice/teach-tools')
    const turn = await beginVoiceTurn(w.voice, 'Two keys in one bucket.')
    const result = await executeVoiceTool({ sessionId: w.voice, userId: w.userId, timeZone: 'UTC', turn }, 'record_answer', { question_index: 0, user_answer: 'Two keys in one bucket.' })
    return { shown: (result.output as { score?: number }).score === 1, storedOn: (await prisma.voiceDrillAttempt.findFirst({ where: { userId: w.userId } }))?.topicId }
  },
}

/** Where a result belongs after a change: the topic it was asked for, the one that was merged into, no topic, or not kept (there is nowhere to show it). */
type Kept = 'source' | 'target' | 'no topic' | 'not kept'
const changes: { name: string; change: (w: World) => Promise<void>; kept: Kept; except?: Record<string, Kept>; evidence: boolean }[] = [
  { name: 'the topic is merged into another', change: merge, kept: 'target', evidence: true },
  { name: 'its ideas are extracted again', change: extractAgain, kept: 'source', evidence: false },
  { name: 'the topic is deleted', change: deleteTopic, kept: 'no topic', except: { recall: 'not kept', quiz: 'not kept' }, evidence: false },
]

for (const { name, change, kept, except, evidence } of changes) {
  for (const [surface, answer] of Object.entries(surfaces)) {
    test(`${surface}: the paid result is kept when ${name} during the call`, async (t) => {
      if (!available) return t.skip('no migrated test database')
      const w = await world()
      during = () => change(w)
      const { shown, storedOn } = await answer(w)
      assert.equal(during, null, 'the change ran during the call')
      const expected = except?.[surface] ?? kept
      assert.equal(shown, expected !== 'not kept')
      assert.equal(storedOn, { source: w.source, target: w.target, 'no topic': null, 'not kept': undefined }[expected])
      const events = await prisma.evidenceEvent.findMany({ where: { userId: w.userId }, select: { topicId: true, conceptId: true } })
      assert.deepEqual(events, evidence ? [{ topicId: w.target, conceptId: w.concept }] : [])
    })
  }
}

test('reader: an explanation of a passage that carries no idea follows its topic into the one it is merged into', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const w = await world()
  await prisma.conceptClaim.deleteMany({ where: { conceptId: w.concept } })
  during = () => merge(w)
  assert.deepEqual(await surfaces['explain this'](w), { shown: true, storedOn: w.target })
})

test('reader: an explanation is kept, with its quote and no file, when the file is deleted during the call', async (t) => {
  if (!available) return t.skip('no migrated test database')
  const w = await world()
  during = () => deleteFile(w)
  assert.equal((await surfaces['explain this'](w)).shown, true)
  const note = await prisma.marginNote.findFirstOrThrow({ where: { userId: w.userId } })
  assert.equal(note.materialId, null)
  assert.equal(note.quote, 'Two keys in one bucket collide.')
})
