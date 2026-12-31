import test from 'node:test'
import assert from 'node:assert/strict'
import { LEGACY_IDK_MARKER } from '@/lib/learning/quiz-answers'
import { parseSession } from './quiz-session'

test('a session stored before confidence existed (plain string answers) converts', () => {
  const stored = JSON.stringify({ answers: { '0': 'B', '1': 'a short answer', '2': '  ' }, index: 1 })
  const session = parseSession(stored)
  assert.deepEqual(session, {
    answers: { '0': { answer: 'B' }, '1': { answer: 'a short answer' }, '2': { answer: '  ' } },
    index: 1,
  })
})

test('a draft saved with the old marker text still reads as "I don\'t know"', () => {
  const session = parseSession(JSON.stringify({ answers: { '0': { answer: LEGACY_IDK_MARKER }, '1': LEGACY_IDK_MARKER }, index: 1 }))!
  assert.deepEqual(session.answers, { '0': { answer: '', idk: true }, '1': { answer: '', idk: true } })
})
