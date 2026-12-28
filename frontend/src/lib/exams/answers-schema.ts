import { z } from 'zod'
import { record } from '@/lib/api/fields'
import { MAX_EXAM_QUESTIONS } from './attempt-timing'

/** The `{ answers }` body of an autosave or a submit. Values are cleaned by `sanitizeAnswers`; the body size is capped by the reader. */
export const examAnswersSchema = z.object({ answers: record(z.unknown(), MAX_EXAM_QUESTIONS * 2, 4) })
