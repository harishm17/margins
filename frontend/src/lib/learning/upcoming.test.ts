import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays, buildPlan, type PlanTopic } from './plan'
import { upcomingRows } from './upcoming'

const now = new Date('2026-11-05T17:00:00Z')
const topic = (id: string, orderIndex: number): PlanTopic => ({
  id,
  name: id,
  unitId: null,
  orderIndex,
  prerequisiteIds: [],
  estimatedMinutes: 30,
  examRelevant: false,
  learned: false,
  started: false,
  quizzed: false,
  mastery: null,
  reviewDueAt: null,
  learnedToday: false,
})
const plan = (examDate: string | null) =>
  buildPlan({ now, timeZone: 'UTC', examDate, dailyMinutes: 60, topics: [topic('Sorting', 0), topic('Hashing', 1)], units: [], unitMocksDone: [], fullMocksDoneInFinalWeek: 0, doneToday: [] })

test('the short plan is three days, the days between in one row, the day before the exam and the exam', () => {
  const rows = upcomingRows(plan('2026-11-21'))
  assert.deepEqual(rows.map((row) => row.kind), ['day', 'day', 'day', 'gap', 'day', 'exam'])
  assert.equal(rows[0].key, addDays('2026-11-05', 1))
  assert.equal(rows[4].key, '2026-11-20')
})

test('every day up to a near exam has one row, once', () => {
  for (const examDate of ['2026-11-06', '2026-11-08', '2026-11-09', '2026-11-10']) {
    const rows = upcomingRows(plan(examDate))
    assert.equal(rows.filter((row) => row.kind === 'exam').length, 1, examDate)
    assert.equal(new Set(rows.map((row) => row.key)).size, rows.length, examDate)
    assert.ok(rows.every((row) => row.kind !== 'gap'), examDate)
  }
  assert.deepEqual(upcomingRows(plan('2026-11-05')), [])
})

test('without an exam date it is the next three days', () => {
  assert.deepEqual(upcomingRows(plan(null)).map((row) => row.kind), ['day', 'day', 'day'])
})
