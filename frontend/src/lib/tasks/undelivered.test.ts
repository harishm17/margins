import test from 'node:test'
import assert from 'node:assert/strict'
import { markJobFailed, TaskEnqueueError, type TaskPayload } from './dispatch'

type Row = { id: string; status: string; startedAt: Date | null }
const payloadFor = (jobId: string) => ({ jobId, jobType: 'x' }) as unknown as TaskPayload

/** Stands in for the one Prisma call markJobFailed makes: applies `where` to in-memory rows. */
async function failJob(row: Row): Promise<boolean> {
  let failed = false
  const store = {
    processingJob: {
      async updateMany({ where }: { where: object; data: object }) {
        const w = where as { id: string; status: string; startedAt: null }
        if (row.id === w.id && row.status === w.status && row.startedAt === w.startedAt) failed = true
      },
    },
  }
  await markJobFailed(payloadFor(row.id), new TaskEnqueueError('boom', true), store)
  return failed
}

test('a dispatch that never arrived fails only a job no handler has touched', async () => {
  assert.equal(await failJob({ id: 'j1', status: 'pending', startedAt: null }), true)
})

test('a stored quiz whose dispatch could not reach the AI service is left pending for the reaper', async () => {
  let touched = false
  const store = { processingJob: { async updateMany() { touched = true } } }
  const quiz = { jobId: 'q1', jobType: 'grade_quiz' } as unknown as TaskPayload
  await markJobFailed(quiz, new TaskEnqueueError('unreachable', true), store)
  assert.equal(touched, false)
  // A refusal no retry can fix still fails it.
  await markJobFailed(quiz, new TaskEnqueueError('refused', false), store)
  assert.equal(touched, true)
})

