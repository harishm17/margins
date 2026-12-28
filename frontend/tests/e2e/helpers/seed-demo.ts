import path from 'node:path'
import { readFileSync } from 'node:fs'
import { request, type APIRequestContext } from '@playwright/test'
import { signInApi } from './auth'
import { Deadline, failedJobs, json, missingContent, waitForContent, waitForFiles, waitForJob, waitForTopics, within, type Json } from './course-jobs'
import { stageOutage } from './outage'
import { withPrisma } from './db'

/**
 * The demo account and course the e2e specs share, written through the app's own API against the
 * mock AI service (so it is free and quick): "CS 161 Algorithms" with two uploaded files, four
 * confirmed topics with every kind of study content, a quiz attempt, one graded mock exam and one
 * chat answer, and a second, empty course that stays on the setup guide. Idempotent: each step
 * looks at what exists first, and what is not finished does not count. Everything shares one time limit, and the ids
 * are handed out only when the graded quiz, the graded exam and the chat answer are in the database (`verifyResults`).
 * `global-setup.ts` runs it once per Playwright run.
 */
// An @example.com address: the only kind the test sign-in accepts (src/lib/auth/test-login.ts).
export const DEMO_EMAIL = 'demo@example.com'
const DEMO_NAME = 'Demo Student'
export const DEMO_COURSE = 'CS 161 Algorithms'
const DEMO_COURSE_DESCRIPTION = 'Midterm and final prep: sorting, graphs, hashing and dynamic programming.'
export const SETUP_COURSE = 'Organic Chemistry'

export const FIXTURES = path.join(__dirname, '..', 'fixtures')
export const FIXTURE_PDF = path.join(FIXTURES, 'algorithms.pdf')
export const FIXTURE_DOCX = path.join(FIXTURES, 'hashing.docx')

const FILES = [
  { file: FIXTURE_PDF, filename: 'algorithms.pdf', mime: 'application/pdf' },
  {
    file: FIXTURE_DOCX,
    filename: 'hashing.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
]

// The mock LLM invents placeholder topics that match nothing in the files, so no study content
// could be written from them. These match the sample files.
const TOPICS = [
  ['Sorting algorithms', 'Merge sort, quicksort and heapsort, with their running times and the comparison lower bound.'],
  ['Graph traversal', 'How breadth-first and depth-first search explore a graph, and when to use each.'],
  ['Dynamic programming', 'Optimal substructure, overlapping subproblems, and building solutions bottom up.'],
  ['Hash tables', 'Hash functions, collision resolution by chaining and open addressing, and load factor.'],
]

const MATH_TOPIC = 'Discrete random variables'

// The course structure: two units (with a week each) holding the four hand-made topics. The math
// topic stays outside every unit on purpose, so the demo course shows the "Topics" group too.
// Sources point at the sample files (algorithms.pdf has 4 pages and 4 chunks, hashing.docx has 3
// chunks and no pages), objectives hold math so the header's renderer is exercised.
export const UNITS = [
  { title: 'Sorting and graphs', weekLabel: 'Week 1' },
  { title: 'Dynamic programming and hashing', weekLabel: 'Week 2' },
]
const STRUCTURE: Record<
  string,
  { unit: number; objectives: string[]; minutes: number; after?: string; source: { file: string; pages?: [number, number]; chunks: [number, number] } }
> = {
  'Sorting algorithms': {
    unit: 0,
    objectives: [
      'trace merge sort and quicksort on a small array',
      'compare running times, such as $O(n \\log n)$ and $O(n^2)$',
      'explain why a comparison sort needs $\\Omega(n \\log n)$ comparisons',
    ],
    minutes: 35,
    source: { file: 'algorithms.pdf', pages: [1, 2], chunks: [0, 1] },
  },
  'Graph traversal': {
    unit: 0,
    objectives: ['run breadth-first and depth-first search by hand', 'choose between them for a given problem', 'find shortest paths in an unweighted graph'],
    minutes: 30,
    after: 'Sorting algorithms',
    source: { file: 'algorithms.pdf', pages: [3, 3], chunks: [2, 2] },
  },
  'Dynamic programming': {
    unit: 1,
    objectives: ['spot optimal substructure and overlapping subproblems', 'fill a table bottom up', 'recover the solution from the table'],
    minutes: 45,
    after: 'Graph traversal',
    source: { file: 'algorithms.pdf', pages: [4, 4], chunks: [3, 3] },
  },
  'Hash tables': {
    unit: 1,
    objectives: ['pick a hash function and handle collisions', 'compare chaining with open addressing', 'work out the load factor and its effect on speed'],
    minutes: 25,
    after: 'Sorting algorithms',
    source: { file: 'hashing.docx', chunks: [0, 2] },
  },
}

/** The whole seed, usually 6 to 9 seconds in CI. Less than the time CI gives the specs (playwright.config.ts). */
const FAULT = (process.env.E2E_SEED_FAULTS ?? '').split(' ')[Number(process.env.E2E_WEB_PORT) - 3000]
const SEED_MS = 600_000

export type DemoIds = {
  course: string
  setupCourse: string
  /** The four topics with mock-LLM content. */
  topics: string[]
  /** A fifth topic holding real generated content full of math (fixtures/math-topic.json). */
  mathTopic: string
}

/** The ids `global-setup.ts` stored for this run. */
export function demoIds(): DemoIds {
  const raw = process.env.E2E_DEMO_IDS
  if (!raw) throw new Error('E2E_DEMO_IDS is not set: the demo seed (global-setup.ts) did not run')
  return JSON.parse(raw) as DemoIds
}

async function ensureCourse(api: APIRequestContext, deadline: Deadline, name: string, description?: string): Promise<string> {
  const existing = await withPrisma(
    (prisma) => prisma.project.findFirst({ where: { name, user: { email: DEMO_EMAIL } }, select: { id: true } }),
    deadline.left()
  )
  if (existing) return existing.id
  const body = await json(await api.post('/api/projects', { data: { name, description } }), `create course ${name}`)
  return body.project.id as string
}

const materials = async (api: APIRequestContext, courseId: string) =>
  (await json(await api.get(`/api/projects/${courseId}/materials`), 'materials')).materials as Json[]

const topics = async (api: APIRequestContext, courseId: string) =>
  (await json(await api.get(`/api/projects/${courseId}/topics`), 'topics')).topics as Json[]

type Wait = { deadline: Deadline; earlierFailures: ReadonlySet<string> }

async function ensureMaterials(api: APIRequestContext, courseId: string, wait: Wait) {
  const present = new Set((await materials(api, courseId)).map((item) => item.filename))
  for (const { file, filename, mime } of FILES) {
    if (present.has(filename)) continue
    const response = await api.post(`/api/projects/${courseId}/materials?category=lecture_notes&filename=${filename}`, {
      data: readFileSync(file),
      headers: { 'content-type': mime },
    })
    await json(response, `upload ${filename}`)
  }
  await waitForFiles(api, courseId, FILES.length, wait)
}

async function ensureTopics(api: APIRequestContext, courseId: string, wait: Wait): Promise<Json[]> {
  await waitForTopics(api, courseId, { ...wait, start: true })
  let found = await topics(api, courseId)
  if (found.some((topic) => String(topic.name).endsWith('(mock)'))) {
    for (const topic of found.filter((item) => String(item.name).endsWith('(mock)'))) {
      await json(await api.delete(`/api/topics/${topic.id}`), 'delete mock topic')
    }
    for (const [name, description] of TOPICS) {
      await json(await api.post(`/api/projects/${courseId}/topics`, { data: { name, description } }), `create topic ${name}`)
    }
    found = await topics(api, courseId)
  }
  // Confirming also moves the course out of setup; hand-added topics are confirmed already, the course is not.
  await json(await api.post(`/api/projects/${courseId}/topics/confirm`), 'confirm topics')
  return topics(api, courseId)
}

/** Units, objectives, prerequisites, minutes and sources for the hand-made topics. Idempotent. */
async function ensureStructure(api: APIRequestContext, courseId: string, deadline: Deadline) {
  // The mock plan wrote a unit per file; its topics are gone by now, so those units are empty.
  await withPrisma(
    (prisma) => prisma.unit.deleteMany({ where: { projectId: courseId, title: { endsWith: '(mock)' } } }),
    deadline.left()
  )
  const unitIds: string[] = []
  for (const unit of UNITS) {
    const existing = await withPrisma(
      (prisma) => prisma.unit.findFirst({ where: { projectId: courseId, title: unit.title }, select: { id: true } }),
      deadline.left()
    )
    unitIds.push(
      existing?.id ??
        ((await json(await api.post(`/api/projects/${courseId}/units`, { data: unit }), `create unit ${unit.title}`)).unit.id as string)
    )
  }
  const all = await topics(api, courseId)
  const byName = new Map(all.map((topic) => [String(topic.name), topic.id as string]))
  const materialIds = new Map(
    (await materials(api, courseId)).map((item) => [String(item.filename), item.id as string])
  )
  for (const [name, plan] of Object.entries(STRUCTURE)) {
    const id = byName.get(name)
    if (!id) continue
    await json(
      await api.patch(`/api/topics/${id}`, {
        data: {
          unitId: unitIds[plan.unit],
          objectives: plan.objectives,
          estimatedMinutes: plan.minutes,
          prerequisiteIds: plan.after && byName.get(plan.after) ? [byName.get(plan.after)] : [],
        },
      }),
      `structure ${name}`
    )
    const materialId = materialIds.get(plan.source.file)
    if (!materialId) continue
    await withPrisma(async (prisma) => {
      if ((await prisma.topicSource.count({ where: { topicId: id } })) > 0) return
      await prisma.topicSource.create({
        data: {
          topicId: id,
          materialId,
          pageStart: plan.source.pages?.[0] ?? null,
          pageEnd: plan.source.pages?.[1] ?? null,
          chunkIndexStart: plan.source.chunks[0],
          chunkIndexEnd: plan.source.chunks[1],
          role: 'primary',
        },
      })
    }, deadline.left())
  }
}

/**
 * The study content of the four topics. Asked for only when some is missing: on a course that is used again the request
 * would also start a job for the math topic, which has no concepts and is in neither file, so that job always fails.
 */
async function ensureContent(api: APIRequestContext, courseId: string, topicIds: string[], wait: Wait) {
  if ((await missingContent(topicIds, wait.deadline)).length === 0) return
  await json(await api.post(`/api/projects/${courseId}/generate-missing-content`), 'generate missing content')
  await waitForContent(courseId, topicIds, wait)
}

/** The student's graded quiz on the topic: the id of the attempt. */
async function ensureQuizAttempt(api: APIRequestContext, topicId: string): Promise<string> {
  // A row here is graded: a quiz that waits for its grade is kept elsewhere (quiz_submissions).
  const { attempts } = await json(await api.get(`/api/topics/${topicId}/quiz-attempts`), 'attempts')
  if (attempts.length > 0) return attempts[0].id
  const { content } = await json(await api.get(`/api/topics/${topicId}/content?type=topic_quiz`), 'quiz')
  if (!content) throw new Error(`topic ${topicId} has no quiz to take`)
  const answers: Record<string, string> = {}
  ;(content.contentData as Json[]).forEach((question, index) => {
    const kind = question.question_type
    answers[String(index)] =
      kind === 'multiple_choice'
        ? question.options[0].id
        : kind === 'true_false'
          ? 'true'
          : kind === 'numerical'
            ? '1'
            : 'A queue gives level order, so the first time BFS reaches a node is by a shortest path.'
  })
  const quizSetId = content.metadata?.quiz_set_id
  const submitted = await json(
    await api.post(`/api/topics/${topicId}/quiz-attempts`, { data: { answers, ...(quizSetId ? { quizSetId } : {}) } }),
    'submit quiz'
  )
  // 202, which is a success too: the answers are kept and wait for the AI. The mock is never away, so nothing is worth waiting for.
  if (submitted.status !== 'graded') {
    throw new Error(`the quiz of topic ${topicId} was not graded: ${submitted.status}, submission ${submitted.submissionId}, job ${submitted.jobId} (${submitted.code})`)
  }
  return submitted.attempt.id
}

/** The course's graded mock exam: the id of the submission. */
async function ensureExam(api: APIRequestContext, courseId: string, topicIds: string[], deadline: Deadline): Promise<string> {
  const graded = await withPrisma(
    (prisma) =>
      prisma.examSubmission.findFirst({
        where: { sampleExam: { projectId: courseId }, user: { email: DEMO_EMAIL }, status: 'submitted', gradedAt: { not: null } },
        select: { id: true },
      }),
    deadline.left()
  )
  if (graded) return graded.id
  const { exams } = await json(await api.get(`/api/projects/${courseId}/exams`), 'exams')
  let examId: string
  if (exams.length > 0) {
    examId = exams[0].id
  } else {
    const job = await json(
      await api.post(`/api/projects/${courseId}/generate-exam`, {
        data: { topicIds, totalQuestions: 10, durationMinutes: 30, difficultyLevel: 'medium' },
      }),
      'create exam'
    )
    examId = (await waitForJob(api, job.jobId, 'exam generation', deadline)).resultData.exam_id
  }
  await json(await api.post(`/api/exams/${examId}/attempt`), 'start exam')
  const { exam } = await json(await api.get(`/api/exams/${examId}`), 'exam')
  const answers: Record<string, string | boolean> = {}
  ;(exam.questions as Json[]).forEach((question, index) => {
    const kind = question.question_type
    answers[String(index)] =
      kind === 'multiple_choice'
        ? question.options[0].id
        : kind === 'true_false'
          ? true
          : kind === 'numerical'
            ? '1'
            : 'It depends on the structure of the graph and the order nodes are visited.'
  })
  await json(await api.put(`/api/exams/${examId}/attempt`, { data: { answers } }), 'save exam answers')
  const submitted = await json(await api.post(`/api/exams/${examId}/submit`, { data: { answers } }), 'submit exam')
  await waitForJob(api, submitted.jobId, 'exam grading', deadline)
  return submitted.submissionId
}

/** An answered question in the course's chat: the id of the answer. */
async function ensureChat(api: APIRequestContext, courseId: string, deadline: Deadline): Promise<string> {
  const answered = await withPrisma(
    (prisma) =>
      prisma.chatMessage.findFirst({
        where: { role: 'assistant', content: { not: '' }, thread: { projectId: courseId, user: { email: DEMO_EMAIL } } },
        select: { id: true },
      }),
    deadline.left()
  )
  if (answered) return answered.id
  const response = await api.post(`/api/projects/${courseId}/chat`, {
    data: { question: 'How does breadth-first search differ from depth-first search?' },
    timeout: 180_000,
  })
  const body = await response.text()
  if (!response.ok()) throw new Error(`chat: HTTP ${response.status()} ${body.slice(0, 300)}`)
  const events = body
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Json)
  const failure = events.find((event) => event.type === 'error')
  if (failure) throw new Error(`chat error: ${failure.code} ${failure.message}`)
  const saved = events.find((event) => event.type === 'saved')
  if (!saved) throw new Error(`the chat answer was not saved, the last event: ${JSON.stringify(events.at(-1) ?? null).slice(0, 300)}`)
  return saved.messageId
}

type Results = { quizAttempt: string; examSubmission: string; chatAnswer: string }

/** The three results the specs start from, read back from the database by the ids the steps above gave. */
async function verifyResults(courseId: string, topicId: string, ids: Results, deadline: Deadline) {
  const user = { email: DEMO_EMAIL }
  const [quiz, exam, answer] = await withPrisma(
    (prisma) =>
      Promise.all([
        prisma.quizAttempt.findFirst({ where: { id: ids.quizAttempt, topicId, user }, select: { results: true } }),
        prisma.examSubmission.findFirst({
          where: { id: ids.examSubmission, sampleExam: { projectId: courseId }, user },
          select: { status: true, gradedAt: true, aiGrading: true },
        }),
        prisma.chatMessage.findFirst({
          where: { id: ids.chatAnswer, role: 'assistant', thread: { projectId: courseId, user } },
          select: { content: true },
        }),
      ]),
    deadline.left()
  )
  const missing: string[] = []
  // One entry for each question, by its number.
  if (Object.keys((quiz?.results as Json | undefined) ?? {}).length === 0) missing.push(`a graded quiz (attempt ${ids.quizAttempt})`)
  const score = (exam?.aiGrading as Json | null | undefined)?.overall_score
  if (exam?.status !== 'submitted' || !exam.gradedAt || typeof score !== 'number') missing.push(`a graded exam (submission ${ids.examSubmission})`)
  if (!answer?.content.trim()) missing.push(`a saved chat answer (message ${ids.chatAnswer})`)
  if (missing.length > 0) throw new Error(`the demo course ${courseId} is not ready, the database does not have: ${missing.join(', ')}`)
}

/**
 * A topic written from a live run's output instead of the mock LLM's: key-concept chips and step
 * titles with LaTeX, currency inside and outside math, prose in math mode, long display math.
 * The mock content never stresses the renderer or the layout, this does.
 */
async function ensureMathTopic(api: APIRequestContext, courseId: string, deadline: Deadline): Promise<string> {
  const algorithms = (await materials(api, courseId)).find((item) => item.filename === 'algorithms.pdf')?.id as string
  // Sources in the fixture name the sample PDF by a placeholder; the real id exists only now.
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'math-topic.json'), 'utf8').replaceAll('__ALGORITHMS_PDF__', algorithms)) as Json
  let topicId = (await topics(api, courseId)).find((topic) => topic.name === MATH_TOPIC)?.id as string | undefined
  if (!topicId) {
    const created = await json(
      await api.post(`/api/projects/${courseId}/topics`, { data: { name: MATH_TOPIC, description: fixture.description } }),
      'create the math topic'
    )
    topicId = created.topic.id as string
  }
  const contents: [string, unknown][] = [
    ['section_notes', fixture.notes],
    ['solved_examples', fixture.examples],
    ['interactive_examples', fixture.practice],
    ['topic_quiz', fixture.quiz],
  ]
  await withPrisma(async (prisma) => {
    for (const [contentType, contentData] of contents) {
      await prisma.topicContent.upsert({
        where: { topicId_contentType: { topicId: topicId as string, contentType } },
        create: { topicId: topicId as string, contentType, contentData: contentData as object },
        update: { contentData: contentData as object },
      })
    }
  }, deadline.left())
  await json(await api.post(`/api/projects/${courseId}/topics/confirm`), 'confirm topics')
  return topicId
}

// The specs sign in with the local-only test sign-in, and the demo data is made up: local stacks only.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

export async function seedDemo(baseURL: string): Promise<DemoIds> {
  const host = new URL(baseURL).hostname.replace(/^\[|\]$/g, '')
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to seed the demo account on ${host}: the e2e specs only run ` +
        'against a local stack (PLAYWRIGHT_BASE_URL=http://localhost:<port>).',
    )
  }
  const deadline = new Deadline(SEED_MS)
  const context = await request.newContext({ baseURL, timeout: 120_000 })
  const api = within(deadline, context)
  try {
    await signInApi(api, DEMO_EMAIL, DEMO_NAME)
    // The demo student has closed the one-time "try before it helps" card, so it does not push every topic
    // page down in the specs that share this account (topic-path.spec.ts covers the card with its own accounts).
    await withPrisma(
      (prisma) => prisma.user.updateMany({ where: { email: DEMO_EMAIL, seenEffortIntroAt: null }, data: { seenEffortIntroAt: new Date() } }),
      deadline.left()
    )
    const course = await ensureCourse(api, deadline, DEMO_COURSE, DEMO_COURSE_DESCRIPTION)
    const wait = { deadline, earlierFailures: await failedJobs(course, deadline) }
    await ensureMaterials(api, course, wait)
    // Later runs find the math topic too; it is not one of the four mock-content topics.
    const found = (await ensureTopics(api, course, wait)).filter((topic) => topic.name !== MATH_TOPIC)
    const topicIds = found.map((topic) => topic.id as string)
    await ensureContent(api, course, topicIds, wait)
    if (FAULT === 'no-quiz') await withPrisma((prisma) => prisma.topicContent.deleteMany({ where: { topicId: found[0].id, contentType: 'topic_quiz' } }))
    if (FAULT === 'quiz') {
      // The mock's quiz has no question that needs the AI, so it gets one, and then the AI is away.
      await withPrisma(async (prisma) => {
        const quiz = await prisma.topicContent.findFirstOrThrow({ where: { topicId: found[0].id, contentType: 'topic_quiz' } })
        const question = { question_type: 'short_answer', question_text: 'Why?', sample_answer: 'So.', key_points: ['so'], points: 2 }
        const questions = [...(quiz.contentData as object[]), question]
        await prisma.topicContent.update({ where: { id: quiz.id }, data: { contentData: questions } })
        await prisma.topicQuiz.updateMany({ where: { topicId: found[0].id, kind: 'standard' }, data: { questions } })
      })
      stageOutage('LLM_CREDIT_EXHAUSTED')
    }
    const results = {
      quizAttempt: await ensureQuizAttempt(api, found[0].id),
      examSubmission: await ensureExam(api, course, topicIds, deadline),
      chatAnswer: await ensureChat(api, course, deadline),
    }
    if (FAULT === 'chat') await withPrisma((prisma) => prisma.chatMessage.updateMany({ where: { id: results.chatAnswer }, data: { content: '' } }))
    if (FAULT === 'exam') await withPrisma((prisma) => prisma.examSubmission.updateMany({ where: { id: results.examSubmission }, data: { gradedAt: null } }))
    const mathTopic = await ensureMathTopic(api, course, deadline)
    // Last, so that the content above is written the way a hand-made topic's is: from a search.
    await ensureStructure(api, course, deadline)
    const setupCourse = await ensureCourse(api, deadline, SETUP_COURSE, 'Reaction mechanisms and synthesis.')
    await verifyResults(course, found[0].id, results, deadline)
    return { course, setupCourse, topics: topicIds, mathTopic }
  } catch (error) {
    if (!deadline.over) throw error
    throw new Error(`the demo seed did not finish in its ${SEED_MS / 1000} s: ${error instanceof Error ? error.message : error}`, { cause: error })
  } finally {
    await context.dispose()
  }
}
