import type { APIRequestContext, APIResponse } from '@playwright/test'
import { withPrisma } from './db'

/**
 * Waits for a course's background jobs: files read, topics found, study content written. Each ends when what the jobs
 * should leave behind is there and none is still running. It fails at once, naming the job, when one has failed for good
 * (`failed` is final: an attempt that will be repeated goes back to `pending`), and never outlasts its time.
 */

export type Json = Record<string, any>

/** The body of an answer that must be a success. */
export async function json(response: APIResponse, what: string): Promise<Json> {
  if (!response.ok()) throw new Error(`${what}: HTTP ${response.status()} ${(await response.text()).slice(0, 300)}`)
  const text = await response.text()
  return text ? JSON.parse(text) : {}
}

/**
 * One time limit for everything it is given to: the calls and the waits that share it end together. When it is over, the
 * requests in flight are aborted (`within`), the database cancels the query it is running (`withPrisma`), and no new
 * call starts.
 */
export class Deadline {
  readonly signal: AbortSignal
  private readonly endsAt: number

  constructor(readonly ms: number) {
    this.endsAt = Date.now() + ms
    this.signal = AbortSignal.timeout(ms)
  }

  get over() {
    return Date.now() >= this.endsAt
  }

  /** The milliseconds that remain. Throws when there are none. */
  left(): number {
    if (this.over) throw new Error(`no time left of the ${this.ms / 1000} s`)
    return this.endsAt - Date.now()
  }
}

const REQUESTS = new Set<PropertyKey>(['get', 'head', 'post', 'put', 'patch', 'delete', 'fetch'])

/** The longest one request may take, when it does not give a `timeout` of its own. */
const REQUEST_MS = 120_000

/** The same request client, whose every request ends by the deadline, and before it after its own time. */
export function within(deadline: Deadline, api: APIRequestContext): APIRequestContext {
  return new Proxy(api, {
    get(target, name) {
      const value = Reflect.get(target, name)
      if (typeof value !== 'function') return value
      if (!REQUESTS.has(name)) return value.bind(target)
      return (url: string, options: { timeout?: number } = {}) =>
        value.call(target, url, { ...options, signal: deadline.signal, timeout: Math.min(options.timeout ?? REQUEST_MS, deadline.left()) })
    },
  })
}

type Step<T> = { value: T } | { waiting: string }

/** Asks `check` until it has a value or the deadline is over. The error says what was still missing at the last look. */
async function waitUntil<T>(what: string, deadline: Deadline, check: () => Promise<Step<T>>, intervalMs = 200): Promise<T> {
  let waiting = 'nothing answered'
  for (;;) {
    try {
      deadline.left()
      const step = await check()
      if ('value' in step) return step.value
      waiting = step.waiting
    } catch (error) {
      // A call that ran out of time says less than what the wait was for.
      throw deadline.over ? new Error(`${what}: not done when the ${deadline.ms / 1000} s were over (${waiting})`) : error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

type Job = { id: string; jobType: string; status: string; stage: string | null; errorCode: string | null; errorMessage: string | null; targetKey: string | null }

const describe = (job: Job) => `${job.jobType} job ${job.id} (${job.targetKey ?? 'no target'})`

const readJobs = (courseId: string, types: string[], deadline: Deadline): Promise<Job[]> =>
  withPrisma(
    (prisma) =>
      prisma.processingJob.findMany({
        where: { projectId: courseId, jobType: { in: types } },
        select: { id: true, jobType: true, status: true, stage: true, errorCode: true, errorMessage: true, targetKey: true },
        orderBy: { createdAt: 'asc' },
      }),
    deadline.left()
  )

/** The course's jobs that failed before this run, which a course that is used again may have. Its waits leave them out. */
export const failedJobs = async (courseId: string, deadline: Deadline): Promise<ReadonlySet<string>> => {
  const failed = await withPrisma((prisma) => prisma.processingJob.findMany({ where: { projectId: courseId, status: 'failed' }, select: { id: true } }), deadline.left())
  return new Set(failed.map((job) => job.id))
}

/** `deadline` is the caller's, when it has more to do in the same time; a wait on its own has two minutes. */
type Options = { deadline?: Deadline; earlierFailures?: ReadonlySet<string> }
const ALONE_MS = 120_000

/** The jobs of these types that are still running. Throws when one has failed, with every failed job in the message. */
async function runningJobs(
  courseId: string,
  types: string[],
  deadline: Deadline,
  earlierFailures: ReadonlySet<string> = new Set(),
  counts: (job: Job) => boolean = () => true
): Promise<Job[]> {
  const jobs = (await readJobs(courseId, types, deadline)).filter(counts)
  const failed = jobs.filter((job) => job.status === 'failed' && !earlierFailures.has(job.id))
  if (failed.length > 0) throw new Error(failed.map((job) => `${describe(job)} failed: ${job.errorCode} ${job.errorMessage}`).join('\n'))
  return jobs.filter((job) => job.status === 'pending' || job.status === 'processing')
}

const listed = (jobs: Job[]) => jobs.map((job) => `${describe(job)} is ${job.status}${job.stage ? `, ${job.stage}` : ''}`).join('; ') || 'no job is running'

/** Waits until the course has `count` files and every one was read and accepted. */
export async function waitForFiles(api: APIRequestContext, courseId: string, count: number, { deadline = new Deadline(ALONE_MS), earlierFailures }: Options = {}) {
  const calls = within(deadline, api)
  await waitUntil(`the files of course ${courseId}`, deadline, async () => {
    const running = await runningJobs(courseId, ['validate_material'], deadline, earlierFailures)
    const files = (await json(await calls.get(`/api/projects/${courseId}/materials`), 'materials')).materials as Json[]
    const refused = files.filter((file) => file.validationStatus === 'invalid')
    if (refused.length > 0) throw new Error(refused.map((file) => `${file.filename} was refused: ${file.validationNotes}`).join('\n'))
    const valid = files.filter((file) => file.validationStatus === 'valid').length
    return valid === files.length && valid >= count ? { value: true } : { waiting: `${valid} of ${count} files are valid; ${listed(running)}` }
  })
}

/**
 * Waits until the course's topics are found and the job that found them is done: the job stores the topics first and then
 * marks the ones on past exams, and Confirm is refused (409) until it has ended. Topic finding starts by itself once the
 * last file is chunked. With `start` it is asked for when it did not.
 */
export async function waitForTopics(api: APIRequestContext, courseId: string, { deadline = new Deadline(ALONE_MS), earlierFailures, start = false }: Options & { start?: boolean } = {}) {
  const calls = within(deadline, api)
  // Looked at every 3 seconds only: between two jobs none is running, and asking then could start a second extraction.
  let askAt = Date.now() + 3000
  await waitUntil(`the topics of course ${courseId}`, deadline, async () => {
    // The topics first: read after the jobs, they could be there while the job that began in between still marks them.
    const found = ((await json(await calls.get(`/api/projects/${courseId}/topics`), 'topics')).topics as Json[]).length
    const running = await runningJobs(courseId, ['validate_material', 'chunk_material', 'extract_topics'], deadline, earlierFailures)
    if (found > 0 && !running.some((job) => job.jobType === 'extract_topics')) return { value: true }
    if (start && found === 0 && running.length === 0 && Date.now() >= askAt) {
      askAt = Date.now() + 3000
      const response = await calls.post(`/api/projects/${courseId}/extract-topics`)
      // The one refusal that waiting helps: the files are valid and not chunked yet. Every other one is an error.
      const notYet = response.status() === 409 && /still being processed/.test(await response.text())
      if (!notYet) await json(response, 'extract topics')
    }
    return { waiting: `${found} topics; ${listed(running)}` }
  })
}

const STUDY_TYPES = ['section_notes', 'solved_examples', 'interactive_examples', 'topic_quiz']
/** A job's follow-up jobs are created within moments of its end. None for this long means that no more will come. */
const CHAIN_GAP_MS = 20_000

/** What these topics still lack of their study content: concepts, warm-up, notes, both example sets and quiz. */
export async function missingContent(topicIds: string[], deadline: Deadline): Promise<string[]> {
  const topics = await withPrisma(
    (prisma) =>
      prisma.topic.findMany({
        where: { id: { in: topicIds } },
        select: {
          name: true,
          content: { select: { contentType: true } },
          concepts: { where: { status: 'active' }, select: { id: true }, take: 1 },
          topicQuizzes: { where: { kind: 'warmup' }, select: { id: true }, take: 1 },
        },
      }),
    deadline.left()
  )
  if (topics.length !== topicIds.length) throw new Error(`${topics.length} of the ${topicIds.length} topics are in the database`)
  return topics.flatMap((topic) => {
    const present = new Set(topic.content.map((item) => item.contentType))
    if (topic.concepts.length > 0) present.add('concepts')
    if (topic.topicQuizzes.length > 0) present.add('warmup')
    return ['concepts', 'warmup', ...STUDY_TYPES].filter((type) => !present.has(type)).map((type) => `${type} of ${topic.name}`)
  })
}

/** Waits until these topics of the course have all their study content. The jobs of its other topics do not count. */
export async function waitForContent(courseId: string, topicIds: string[], { deadline = new Deadline(ALONE_MS), earlierFailures }: Options = {}) {
  let idleSince: number | null = null
  const ofTheseTopics = (job: Job) => topicIds.some((id) => job.targetKey?.startsWith(`content:${id}:`))
  await waitUntil(`the study content of course ${courseId}`, deadline, async () => {
    const missing = await missingContent(topicIds, deadline)
    const running = await runningJobs(courseId, ['generate_content'], deadline, earlierFailures, ofTheseTopics)
    if (missing.length === 0 && running.length === 0) return { value: true }
    const waiting = `missing: ${missing.join(', ') || 'nothing'}; ${listed(running)}`
    idleSince = running.length > 0 ? null : (idleSince ?? Date.now())
    if (idleSince !== null && Date.now() - idleSince > CHAIN_GAP_MS) throw new Error(`the study content of course ${courseId} stopped being written (${waiting})`)
    return { waiting }
  })
}

/** Waits for one job to complete, and returns it. */
export async function waitForJob(api: APIRequestContext, jobId: string, what: string, deadline: Deadline): Promise<Json> {
  const calls = within(deadline, api)
  return waitUntil<Json>(`${what}, job ${jobId}`, deadline, async () => {
    const job = await json(await calls.get(`/api/jobs/${jobId}`), what)
    if (job.status === 'failed') throw new Error(`${what} failed: job ${jobId} ${job.errorCode}`)
    return job.status === 'completed' ? { value: job } : { waiting: `it is ${job.status}${job.stage ? `, ${job.stage}` : ''}` }
  })
}
