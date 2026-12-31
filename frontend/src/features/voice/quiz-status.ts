import type { VoiceStyle } from './voice-api'

/**
 * Whether Quiz me can begin, known before Start (the server works it out without a model call): it can when the topic has quiz
 * questions the coach can ask aloud, or notes to write questions from. Otherwise `reason` says which is missing: no quiz at all,
 * or a quiz made only of working that cannot be asked out loud (`total` is how many questions it has).
 */
export type VoiceQuizStatus = { state: 'ready' } | { state: 'writes' } | { state: 'missing'; reason: 'no_quiz' | 'not_speakable'; total: number }

export const quizIsMissing = (quiz: VoiceQuizStatus | undefined): quiz is Extract<VoiceQuizStatus, { state: 'missing' }> => quiz?.state === 'missing'

/** Whether the chosen style needs the quiz: Quiz me does, and so does a sprint. Teach it back and Read it with me do not. */
export const styleNeedsQuiz = (mode: 'topic' | 'sprint', style: VoiceStyle) => mode === 'sprint' || style === 'oral_quiz'

/** What the lobby tells the student when Quiz me cannot begin: the title, what exactly is missing, and the way forward. */
export function quizMissingCopy(mode: 'topic' | 'sprint', quiz: Extract<VoiceQuizStatus, { state: 'missing' }>, otherStylesWork: boolean) {
  const others = otherStylesWork ? ' Teach it back and Read it with me work without a quiz.' : ''
  if (quiz.reason === 'not_speakable') {
    return {
      title: "Quiz me can't ask these questions out loud",
      text:
        (mode === 'sprint'
          ? "The quizzes for these topics are made of calculations and working that can't be asked out loud."
          : `This topic's quiz has ${quiz.total === 1 ? '1 question' : `${quiz.total} questions`}, and each one is a calculation or working that can't be asked out loud.`) +
        ` Practice them in the quiz instead.${others}`,
      action: 'Open the quiz',
    }
  }
  return {
    title: mode === 'sprint' ? 'Voice practice needs a quiz first' : 'Quiz me needs a quiz first',
    text:
      (mode === 'sprint' ? 'None of these topics has a quiz yet.' : "This topic doesn't have a quiz yet, so there are no questions to ask.") +
      ` Write one, then come back.${others}`,
    action: mode === 'sprint' ? 'Go to topics' : 'Write the quiz',
  }
}

/** What the lobby says while Start writes the questions from the notes (it can take a minute), and before Start when it will. */
export const WRITING_QUESTIONS_LINE = 'Writing your questions from your notes. This can take about a minute.'
export const WRITES_AT_START_LINE = 'Margins writes the questions from your notes when you start. That takes about a minute, and the questions are kept for next time.'

/** Whether Start has to write questions first: the topic has no quiz question to ask aloud, or a quick round has topics like that. */
export function startWritesQuestions(mode: 'topic' | 'sprint', style: VoiceStyle, quiz: VoiceQuizStatus | undefined, sprintWrites: number): boolean {
  if (!styleNeedsQuiz(mode, style)) return false
  return mode === 'sprint' ? sprintWrites > 0 : quiz?.state === 'writes'
}
