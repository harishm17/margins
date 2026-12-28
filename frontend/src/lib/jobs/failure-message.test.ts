import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickGenerationFailures, type GenerationJobRow } from './failure-message'

const row = (id: string, targetKey: string, status: string, errorCode: string | null = null): GenerationJobRow => ({
  id,
  targetKey,
  status,
  errorCode,
})

test('a failure is listed when its latest job failed and the content is missing', () => {
  const failures = pickGenerationFailures(
    [row('j2', 'content:t1:topic_quiz', 'failed', 'NO_SOURCE_MATERIAL'), row('j1', 'content:t1:topic_quiz', 'failed', 'LLM_UNAVAILABLE')],
    () => false
  )
  assert.equal(failures.length, 1)
  assert.equal(failures[0].jobId, 'j2')
  assert.equal(failures[0].errorCode, 'NO_SOURCE_MATERIAL')
})

test('a retry that is running or finished clears the failure', () => {
  assert.deepEqual(
    pickGenerationFailures([row('j2', 'content:t1:topic_quiz', 'processing'), row('j1', 'content:t1:topic_quiz', 'failed')], () => false),
    []
  )
  assert.deepEqual(
    pickGenerationFailures([row('j2', 'content:t1:topic_quiz', 'completed'), row('j1', 'content:t1:topic_quiz', 'failed')], () => false),
    []
  )
})

test('a failure is dropped once the content exists anyway', () => {
  const failures = pickGenerationFailures(
    [row('j1', 'content:t1:section_notes', 'failed'), row('j3', 'content:t2:section_notes', 'failed')],
    (topicId, type) => topicId === 't1' && type === 'section_notes'
  )
  assert.deepEqual(failures.map((failure) => failure.topicId), ['t2'])
})
