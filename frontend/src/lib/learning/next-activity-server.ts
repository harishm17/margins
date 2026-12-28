import { prisma } from '@/lib/db/prisma'
import { blockedCode } from '@/lib/ai/status'
import { getAiStatus } from '@/server/ai-status'
import { conceptMastery, type ConceptKind } from './concept-mastery'
import { Rating } from 'ts-fsrs'
import { needsInstruction } from './instruction'
import { stateFromMemoryRow } from './mastery'
import { asQuestionList } from './quiz-questions'
import { inferStages } from './stage-inference'
import { newestAttemptsOf, writtenGapConcepts } from './explainer-server'
import { localDay } from './study-plan-time'
import { studentTimeZone } from './student-time-zone'
import { UNKNOWN_BAND_INPUTS, bandInputsFromState, conceptBand } from './level'
import { activityWithHref, type NextActivity, type TopicConceptState, type TopicLearningState } from './next-activity'
import { exampleConcepts } from '@/features/topic/content'
import { CONTENT_TYPE_BY_KIND } from '@/features/topic/types'
import { loadPracticeState } from './practice-done'
import { warmupPriorByConcept } from './warmup-bracket'
import { latestWarmupResultsOf } from './warmup-session'
import { drillsOnHand } from './review-bank'
import { conceptPassages } from '@/lib/reader/concept-passages'
import { isRecord } from '@/lib/utils/is-record'

/**
 * Gathers the state the next-activity cascade reads (spec §8.1) for one student and one topic.
 *
 * A topic uses concepts only once its history has been converted to evidence (Topic.evidenceBackfilledAt),
 * the same switch that moves its mastery onto concepts (lib/learning/mastery.ts). Before that, and for a
 * topic whose extraction failed or has not run, `concepts` is empty and the cascade keeps the old path.
 */

// The warm-up and the reader's own evidence (checks, explanations) come before a topic is studied: they do not show it was.
const NOT_STUDIED = new Set(['implicit', 'warmup', 'reader', 'instruction'])

const latest = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>((best, date) => (date && (!best || date > best) ? date : best), null)

/**
 * The concepts a recall attempt left with a missing or incorrect claim. The grader's result lists its
 * verdict per claim; an unreadable result has no gaps.
 */
export function recallGapConcepts(result: unknown): string[] {
  if (!isRecord(result) || !Array.isArray(result.claims)) return []
  const gaps = new Set<string>()
  for (const claim of result.claims) {
    if (!isRecord(claim)) continue
    const id = claim.concept_id ?? claim.conceptId
    const verdict = claim.verdict
    if (typeof id === 'string' && (verdict === 'missing' || verdict === 'incorrect')) gaps.add(id)
  }
  return [...gaps]
}

/**
 * The concepts still left with a gap after a student's recall attempts, newest first. A recall has a card per
 * objective, so the gaps are read across the cards: each concept is judged by the newest attempt that covered
 * it, and a gap closed by a later attempt is gone.
 */
export function latestRecallGaps(results: unknown[]): string[] {
  const decided = new Set<string>()
  const gaps: string[] = []
  for (const result of results) {
    if (!isRecord(result) || !Array.isArray(result.claims)) continue
    const here = new Set<string>()
    for (const claim of result.claims) {
      if (!isRecord(claim)) continue
      const id = claim.concept_id ?? claim.conceptId
      if (typeof id === 'string' && id) here.add(id)
    }
    const open = new Set(recallGapConcepts(result))
    for (const id of here) {
      if (decided.has(id)) continue
      decided.add(id)
      if (open.has(id)) gaps.push(id)
    }
  }
  return gaps
}

/** A quiz set is a transfer quiz when every question in it is hard. */
export function isHardSet(questions: Record<string, unknown>[]): boolean {
  return questions.length > 0 && questions.every((q) => q.difficulty === 'hard')
}

/** The job key of a topic's worked examples. */
const examplesTarget = (topicId: string) => `content:${topicId}:${CONTENT_TYPE_BY_KIND.examples}`

/** When this job failed, or null when it did not (or there is none). */
const failedAt = (job: { status: string; createdAt: Date; completedAt: Date | null } | undefined): Date | null =>
  job?.status === 'failed' ? (job.completedAt ?? job.createdAt) : null

type PrerequisiteEdge = { sourceId: string; targetId: string }

// A prerequisite under either line sends a struggling student to a drill on it (spec 8.1, rule 7).
const WEAK_PREREQUISITE_RETRIEVABILITY = 0.8
const WEAK_PREREQUISITE_MASTERY = 0.4

/**
 * The weakest prerequisite of each concept that a drill can be on: active, in a confirmed topic (lowest mastery now, then lowest retrievability, then the first in
 * course order), among all its prerequisites whether or not they belong to this topic, and whether it is weak
 * enough for a drill. A prerequisite with no memory counts as 0.
 */
async function weakestPrerequisites(userId: string, edges: PrerequisiteEdge[], now: Date): Promise<Map<string, { id: string; weak: boolean }>> {
  const out = new Map<string, { id: string; weak: boolean }>()
  const ids = [...new Set(edges.map((e) => e.sourceId))]
  if (ids.length === 0) return out
  const [concepts, memories] = await Promise.all([
    prisma.concept.findMany({
      where: { id: { in: ids }, status: 'active', topic: { userConfirmed: true } },
      orderBy: [{ topic: { orderIndex: 'asc' } }, { orderIndex: 'asc' }, { name: 'asc' }],
      select: { id: true, kind: true },
    }),
    prisma.conceptMemory.findMany({ where: { userId, conceptId: { in: ids } } }),
  ])
  const kindOf = new Map(concepts.map((c) => [c.id, c.kind]))
  const place = new Map(concepts.map((c, index) => [c.id, index]))
  const memoryOf = new Map(memories.map((m) => [m.conceptId, m]))
  const score = (id: string) => {
    const memory = memoryOf.get(id)
    if (!memory) return { mastery: 0, retrievability: 0 }
    return conceptMastery(stateFromMemoryRow(memory), (kindOf.get(id) ?? 'concept') as ConceptKind, now)
  }
  const targets = new Set(edges.map((e) => e.targetId))
  for (const target of targets) {
    const options = edges.filter((e) => e.targetId === target && kindOf.has(e.sourceId)).map((e) => ({ id: e.sourceId, ...score(e.sourceId) }))
    options.sort((a, b) => a.mastery - b.mastery || a.retrievability - b.retrievability || (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0))
    const weakest = options[0]
    if (weakest) out.set(target, { id: weakest.id, weak: weakest.retrievability < WEAK_PREREQUISITE_RETRIEVABILITY || weakest.mastery < WEAK_PREREQUISITE_MASTERY })
  }
  return out
}

/**
 * The concepts that had an easier step after their last fail (spec 8.1, rule 7): a worked example delivered on them
 * (an instruction event of that kind), or a drill on them, or on a prerequisite for them, started after `lastFailAt` and
 * worked through; and those whose pages were opened after it. A drill whose questions could not be made counts too: there
 * is none to go back to. So the rule cannot repeat without a new fail; a drill left half done is offered again.
 */
async function easierStepSince(userId: string, projectIds: string[], fails: Map<string, Date>): Promise<{ easier: Set<string>; reread: Set<string> }> {
  const out = { easier: new Set<string>(), reread: new Set<string>() }
  if (fails.size === 0) return out
  const earliest = new Date(Math.min(...[...fails.values()].map((d) => d.getTime())))
  const [shown, drills] = await Promise.all([
    prisma.evidenceEvent.findMany({
      where: { userId, conceptId: { in: [...fails.keys()] }, source: 'instruction', OR: [{ itemKey: { startsWith: 'instruction:worked_example:' } }, { itemKey: { startsWith: 'instruction:pointer:' } }], createdAt: { gte: earliest } },
      select: { conceptId: true, itemKey: true, createdAt: true },
    }),
    prisma.itemSession.findMany({ where: { userId, projectId: { in: projectIds }, kind: 'drill', createdAt: { gte: earliest } }, select: { results: true, createdAt: true, completedAt: true } }),
  ])
  for (const event of shown) if (event.createdAt > (fails.get(event.conceptId) as Date)) (event.itemKey.startsWith('instruction:pointer:') ? out.reread : out.easier).add(event.conceptId)
  for (const session of drills) {
    const { scope, abandoned, failure } = isRecord(session.results) ? session.results : {}
    if (!isRecord(scope) || !((session.completedAt && abandoned !== true) || typeof failure === 'string')) continue
    for (const conceptId of [scope.conceptId, scope.forConceptId]) {
      const failedAt = typeof conceptId === 'string' ? fails.get(conceptId) : undefined
      if (failedAt && session.createdAt > failedAt) out.easier.add(conceptId as string)
    }
  }
  return out
}

/** The concepts of each of these topics with everything the cascade reads about them, in course order. */
async function loadConcepts(userId: string, topicIds: string[], now: Date, timeZone: string): Promise<Map<string, TopicConceptState[]>> {
  const out = new Map<string, TopicConceptState[]>()
  if (topicIds.length === 0) return out
  const rows = await prisma.concept.findMany({
    where: { topicId: { in: topicIds }, status: 'active', project: { userId } },
    orderBy: { orderIndex: 'asc' },
    select: { id: true, topicId: true, kind: true, name: true, projectId: true },
  })
  if (rows.length === 0) return out
  const ids = rows.map((c) => c.id)
  const [memories, edges, quizEvents, warmup] = await Promise.all([
    prisma.conceptMemory.findMany({ where: { userId, conceptId: { in: ids } } }),
    prisma.conceptEdge.findMany({
      where: { type: 'prerequisite', status: { not: 'rejected' }, targetId: { in: ids } },
      select: { sourceId: true, targetId: true },
    }),
    prisma.evidenceEvent.groupBy({ by: ['conceptId'], where: { userId, conceptId: { in: ids }, source: 'quiz', assistance: 0 } }),
    latestWarmupResultsOf(userId, topicIds),
  ])
  const states = new Map(memories.map((m) => [m.conceptId, stateFromMemoryRow(m)]))
  // Only a concept that failed is ever sent to its pages.
  const failed = rows.filter((c) => states.get(c.id)?.lastFailAt)
  const firstClaim = await conceptPassages(userId, [...new Set(failed.map((c) => c.topicId))], failed.map((c) => c.id))
  // A topic's own warm-up is what says what the student knew of its concepts.
  const priors = new Map([...warmup].map(([topicId, results]) => [topicId, warmupPriorByConcept(results)]))
  const memoryOf = new Map(memories.map((m) => [m.conceptId, m]))
  const quizzed = new Set(quizEvents.map((e) => e.conceptId))
  // Only concepts that have failed twice need their weakest prerequisite.
  const failing = new Set(rows.filter((c) => (memoryOf.get(c.id)?.consecutiveFails ?? 0) >= 2).map((c) => c.id))
  const weakest = await weakestPrerequisites(userId, edges.filter((e) => failing.has(e.targetId)), now)
  // Concepts that failed twice and whose last fail may have had an easier step since.
  const lastFails = new Map(
    [...failing].flatMap((id) => {
      const at = states.get(id)?.lastFailAt
      return at ? ([[id, at]] as const) : []
    })
  )
  const projectIds = [...new Set(rows.map((c) => c.projectId))]
  const { easier, reread } = await easierStepSince(userId, projectIds, lastFails)
  // The drills rule 7 may offer.
  const drillOf = new Map([...lastFails.keys()].flatMap((id) => (weakest.get(id)?.weak && !easier.has(id) ? [[id, weakest.get(id)!.id] as const] : [])))
  const drills = await Promise.all(
    projectIds.map((projectId) => drillsOnHand({ userId, projectId, conceptIds: rows.flatMap((c) => (c.projectId === projectId ? (drillOf.get(c.id) ?? []) : [])), now, timeZone }))
  )
  const onHand = new Set(drills.flatMap((ids) => [...ids]))
  const today = localDay(now, timeZone)
  for (const concept of rows) {
    const memory = memoryOf.get(concept.id)
    const replayed = states.get(concept.id) ?? null
    const scored = replayed
      ? conceptMastery(replayed, concept.kind as ConceptKind, now)
      : { mastery: 0, retrievability: 0, label: 'not_started' as const }
    const conceptPrior = priors.get(concept.topicId)?.get(concept.id) ?? null
    const band = replayed
      ? conceptBand(bandInputsFromState(replayed, scored.retrievability, conceptPrior))
      : conceptBand({ ...UNKNOWN_BAND_INPUTS, prior: conceptPrior })
    const state: TopicConceptState = {
      id: concept.id,
      name: concept.name,
      mastery: scored.mastery,
      label: scored.label,
      retrievability: scored.retrievability,
      misconception: memory?.misconception ?? null,
      consecutiveFails: memory?.consecutiveFails ?? 0,
      nUnassisted: memory?.nUnassisted ?? 0,
      hasCard: replayed?.card != null,
      hasQuizEvidence: quizzed.has(concept.id),
      prerequisiteIds: edges.filter((e) => e.targetId === concept.id).map((e) => e.sourceId),
      band,
      needsInstruction: replayed ? needsInstruction(replayed) : false,
      easierStepSinceFail: easier.has(concept.id),
      rereadSinceFail: reread.has(concept.id),
      // The latest rated group was on today's local day and graded Good or Easy (a group of failed first tries grades Again).
      latestGroupGoodToday:
        !!replayed &&
        replayed.latestGrade !== null &&
        replayed.latestGrade >= Rating.Good &&
        replayed.level0Scores.length > 0 &&
        localDay(replayed.level0Scores[replayed.level0Scores.length - 1].at, timeZone) === today,
      lastFailAt: replayed?.lastFailAt ?? null,
      // Only a passage the reader shows: opening it is what records that the idea was read again.
      firstClaim: firstClaim.get(concept.id)?.chunkId ? firstClaim.get(concept.id)! : null,
      weakestPrerequisiteId: weakest.get(concept.id)?.id ?? null,
      prerequisiteWeak: weakest.get(concept.id)?.weak ?? false,
      prerequisiteDrillOnHand: onHand.has(drillOf.get(concept.id) ?? ''),
    }
    const list = out.get(concept.topicId)
    if (list) list.push(state)
    else out.set(concept.topicId, [state])
  }
  return out
}

/**
 * For each topic with a quiz set of all-hard questions, when the student last took such a set (null: never), so a harder
 * quiz can start without the model. A topic with no such set is not in the map. Looks at every set, not a window of attempts.
 */
async function hardQuizStates(userId: string, topicIds: string[]): Promise<Map<string, Date | null>> {
  const sets = await prisma.topicQuiz.findMany({
    where: { topicId: { in: topicIds }, topic: { project: { userId } }, kind: { in: ['standard', 'retry'] } },
    select: { id: true, topicId: true, questions: true },
  })
  const hard = sets.filter((s) => isHardSet(asQuestionList(s.questions) ?? []))
  const out = new Map<string, Date | null>(hard.map((s) => [s.topicId, null]))
  if (hard.length === 0) return out
  const taken = await prisma.quizAttempt.groupBy({
    by: ['topicId'],
    where: { userId, topicId: { in: [...out.keys()] }, quizSetId: { in: hard.map((s) => s.id) } },
    _max: { takenAt: true },
  })
  for (const row of taken) out.set(row.topicId, row._max.takenAt)
  return out
}

type TopicRef = { id: string; unitId: string | null; confirmed: boolean }

type ActivityInput = {
  userId: string
  courseId: string
  topics: TopicRef[]
  listConfirmed: boolean
  now?: Date
  timeZone?: string
}

/**
 * The one function that works out topics' next activities, with their addresses, for every screen: the topic page, the
 * Topics list, Home's Continue card, the course overview's Up next and the plan all come here, so they agree. It reads the
 * AI's status (`getAiStatus`, cached 10 s) once, so an activity that needs the model is not offered while it is down
 * (spec 18.9), and the student's zone for "today". `states` are the topics' learning states (`loadTopicLearningStates`).
 */
export async function resolveTopicActivities(
  input: ActivityInput & { states: Map<string, TopicLearningState> }
): Promise<Map<string, NextActivity & { href: string }>> {
  const now = input.now ?? new Date()
  const timeZone = input.timeZone ?? (await studentTimeZone())
  const ai = blockedCode(await getAiStatus(input.userId)) ? 'down' : 'up'
  return new Map(
    [...input.states].map(([topicId, state]) => [
      topicId,
      activityWithHref(state, { ai, now, timeZone, courseId: input.courseId, topicId, topics: input.topics, listConfirmed: input.listConfirmed }),
    ])
  )
}

/** The next activity of one topic whose learning state the caller has loaded (the topic page). */
export async function resolveTopicActivity(input: ActivityInput & { topicId: string; state: TopicLearningState }): Promise<NextActivity & { href: string }> {
  const { topicId, state, ...rest } = input
  return (await resolveTopicActivities({ ...rest, states: new Map([[topicId, state]]) })).get(topicId)!
}

type LoadOptions = {
  now?: Date
  /** The student's zone, for "today" (the Good-today flag); read from the request when absent. */
  timeZone?: string
}

/** The learning state of one topic. */
export async function loadTopicLearningState(input: { userId: string; topicId: string } & LoadOptions): Promise<TopicLearningState> {
  const { topicId, ...rest } = input
  return (await loadTopicLearningStates({ ...rest, topicIds: [topicId] })).get(topicId)!
}

/** The learning state of each of these topics. The number of queries does not grow with the topics, but for those with an idea that failed (`conceptPassages`). */
export async function loadTopicLearningStates(input: { userId: string; topicIds: string[] } & LoadOptions): Promise<Map<string, TopicLearningState>> {
  const { userId } = input
  const topicIds = [...new Set(input.topicIds)]
  if (topicIds.length === 0) return new Map()
  const now = input.now ?? new Date()
  const timeZone = input.timeZone ?? (await studentTimeZone())

  const mine = { topicId: { in: topicIds }, userId }
  const written = { topicId: { in: topicIds }, topic: { project: { userId } } }
  const [topics, progressRows, warmupBanks, recalls, teachBackAttempts, hardQuiz, events, quizAttempts, nextReviews, practice, examples, examplesJobs, contents, concepts] =
    await Promise.all([
      prisma.topic.findMany({ where: { id: { in: topicIds }, project: { userId } }, select: { id: true, evidenceBackfilledAt: true } }),
      prisma.topicProgress.findMany({ where: mine }),
      prisma.topicQuiz.groupBy({ by: ['topicId'], where: { ...written, kind: 'warmup' } }),
      // The newest answer to each card that was given with the book closed: the set the explainer's visit is written on too.
      newestAttemptsOf(userId, topicIds),
      prisma.recallAttempt.groupBy({ by: ['topicId'], where: { ...mine, kind: 'teach_back' }, _max: { createdAt: true } }),
      hardQuizStates(userId, topicIds),
      // When each kind of evidence was last written.
      prisma.evidenceEvent.groupBy({ by: ['topicId', 'source'], where: mine, _max: { createdAt: true } }),
      prisma.quizAttempt.groupBy({ by: ['topicId'], where: mine }),
      prisma.conceptMemory.groupBy({ by: ['topicId'], where: { ...mine, dueAt: { not: null }, concept: { status: 'active' } }, _min: { dueAt: true } }),
      loadPracticeState(userId, topicIds),
      prisma.topicContent.findMany({ where: { ...written, contentType: CONTENT_TYPE_BY_KIND.examples }, select: { topicId: true, contentData: true } }),
      prisma.processingJob.findMany({ where: { userId, targetKey: { in: topicIds.map(examplesTarget) } }, distinct: ['targetKey'], orderBy: { createdAt: 'desc' }, select: { targetKey: true, status: true, createdAt: true, completedAt: true } }),
      prisma.topicContent.groupBy({ by: ['topicId'], where: written }),
      prisma.concept.groupBy({ by: ['topicId'], where: { topicId: { in: topicIds }, status: 'active', project: { userId } } }),
    ])

  // A topic uses concepts only after its history is converted (the switch mastery uses too).
  const conceptStates = await loadConcepts(userId, topics.filter((topic) => topic.evidenceBackfilledAt).map((topic) => topic.id), now, timeZone)

  const topicsOf = (rows: { topicId: string }[]) => new Set(rows.map((row) => row.topicId))
  const withWarmup = topicsOf(warmupBanks)
  const withAttempts = topicsOf(quizAttempts)
  const withConcepts = topicsOf(concepts)
  const withContent = topicsOf(contents)
  const examplesOf = new Map(examples.map((row) => [row.topicId, row]))
  const examplesJobOf = new Map(examplesJobs.map((job) => [job.targetKey, job]))
  const progressOf = new Map(progressRows.map((row) => [row.topicId, row]))
  const teachBackOf = new Map(teachBackAttempts.map((row) => [row.topicId, row._max.createdAt]))
  const nextReviewOf = new Map(nextReviews.map((row) => [row.topicId, row._min.dueAt]))
  const eventsOf = new Map<string, Map<string, Date | null>>()
  for (const { topicId, source, _max } of events) {
    if (topicId) eventsOf.set(topicId, (eventsOf.get(topicId) ?? new Map()).set(source, _max.createdAt))
  }

  return new Map(
    topicIds.map((topicId) => {
      const progress = progressOf.get(topicId) ?? null
      const attempts = recalls.get(topicId) ?? []
      const lastEvent = eventsOf.get(topicId) ?? new Map<string, Date | null>()

      // Legacy evidence: a finished quiz counts for a topic that has none recorded as events.
      const hasAnyEvidence = [...lastEvent.keys()].some((source) => !NOT_STUDIED.has(source)) || withAttempts.has(topicId) || progress?.quizCompleted === true

      const { readAt, recallAt } = inferStages(progress, hasAnyEvidence)

      // A visit is recorded on each of those attempts when the explainer is opened; one answered since has none yet.
      // Unlocking the gate is not a visit.
      const visits = attempts.map((attempt) => {
        const viewed = isRecord(attempt.explainer) && typeof attempt.explainer.viewedAt === 'string' ? new Date(attempt.explainer.viewedAt) : null
        return viewed && !Number.isNaN(viewed.getTime()) ? viewed : null
      })
      const state: TopicLearningState = {
        concepts: conceptStates.get(topicId) ?? [],
        // Opening a topic makes its concepts, warm-up and notes; one with none of them has not been opened yet.
        prepared: withConcepts.has(topicId) || withWarmup.has(topicId) || withContent.has(topicId),
        practiceDone: practice.done.has(topicId),
        practiceWritten: practice.written.has(topicId),
        exampleConceptIds: exampleConcepts(examplesOf.get(topicId) ?? null),
        examplesFailedAt: failedAt(examplesJobOf.get(examplesTarget(topicId))),
        warmupReady: withWarmup.has(topicId),
        warmupAt: progress?.warmupAt ?? null,
        readAt,
        recallAt,
        recallGaps: latestRecallGaps(attempts.map((attempt) => attempt.result)),
        explainerVisitedAt: visits.every((visit) => visit !== null) ? latest(visits) : null,
        testedOutAt: progress?.testedOutAt ?? null,
        triage: progress?.triage === 'quick' ? 'quick' : null,
        gapExplainerReadyFor: [...new Set(attempts.flatMap((attempt) => writtenGapConcepts(attempt.explainer)))],
        nextReviewAt: nextReviewOf.get(topicId) ?? null,
        lastTeachBackAt: latest([lastEvent.get('teach_back'), teachBackOf.get(topicId)]),
        lastHardQuizAt: hardQuiz.get(topicId) ?? null,
        hardSetOnHand: hardQuiz.has(topicId),
        lastExamAt: lastEvent.get('exam') ?? null,
        hasAnyEvidence,
      }
      return [topicId, state] as const
    })
  )
}
