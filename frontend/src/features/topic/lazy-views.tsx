'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import { whenIdle } from '@/lib/hooks/when-idle'

/**
 * The steps of the topic page, one chunk each: a page shows one step, so its first load carries that one. The server still
 * renders the step into the first response, and `PreloadTopicViews` fetches the others once the page is idle, so moving to
 * another step does not wait for its code.
 */
const load = {
  warmup: () => import('./warmup-view'),
  reader: () => import('./reader-view'),
  recall: () => import('./recall-view'),
  notes: () => import('./notes-view'),
  examples: () => import('./examples-view'),
  practice: () => import('./practice-view'),
  quiz: () => import('./quiz-view'),
  voice: () => import('./voice-view'),
}

export const WarmupView = dynamic(() => load.warmup().then((m) => m.WarmupView))
export const ReaderView = dynamic(() => load.reader().then((m) => m.ReaderView))
export const RemovedFileNotes = dynamic(() => load.reader().then((m) => m.RemovedFileNotes))
export const RecallView = dynamic(() => load.recall().then((m) => m.RecallView))
export const NotesView = dynamic(() => load.notes().then((m) => m.NotesView))
export const ExplainerView = dynamic(() => load.notes().then((m) => m.ExplainerView))
export const ExamplesView = dynamic(() => load.examples().then((m) => m.ExamplesView))
export const PracticeView = dynamic(() => load.practice().then((m) => m.PracticeView))
export const QuizView = dynamic(() => load.quiz().then((m) => m.QuizView))
export const VoiceView = dynamic(() => load.voice().then((m) => m.VoiceView))

export function PreloadTopicViews() {
  // A chunk that cannot be fetched now is asked for again when its step opens.
  React.useEffect(() => whenIdle(() => Object.values(load).forEach((view) => void view().catch(() => {}))), [])
  return null
}
