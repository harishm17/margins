/**
 * Running the step a session is waiting for before the model speaks (spec §19.1).
 *
 * A graded student utterance used to cost two model calls in series: the first only asked for a tool, the second spoke.
 * Now the server decides by rule (utterance.ts) what the utterance is and, for an answer, runs the step the session is
 * waiting for with the same code and the same gates as the tool: oral quiz `record_answer`, teach-back
 * `assess_explanation` (or `record_check` for the new example), guided reading `next_claim` with reveal (the prediction)
 * and `record_check`. The result goes to the one model call as tagged data, `<app_result step="...">`, after the
 * student's words. The tool stays in the model's hands for every case the rules did not cover.
 *
 * Nothing about the steps changes: the "student has spoken" gate, the probes before an explanation, the claim withheld
 * until the explain step, the grading allowance and the evidence are all in the step code, so a pre-run cannot skip one.
 * Where the rules cannot be sure the step is the right one, no step runs and the model decides as before:
 *   - not English (the rules read English phrases), except the Next question button's own words;
 *   - a quiz question that asks for the student's confidence first (the confidence is the model's argument);
 *   - a quiz question that already has an answer (a reply to the feedback, such as the "Why?" follow-up);
 *   - a hint, an ask for the answer, a repeat request, a question back, an acknowledgement or a control word other than
 *     "next" (`planMoveOn` below);
 *   - a very short teach-back reply (under three words) that is not an "I don't know";
 *   - a retry of a turn whose pre-run result is already in the stored conversation.
 */
import type { CoachStyle } from '@/lib/voice/coach-prompt'
import type { VoiceBlock, VoiceMessage } from '@/lib/voice/history'
import { heardSince, type CoachState } from '@/lib/voice/teach-tools'
import { HELP_ASKS_BEFORE_TELLING } from '@/lib/voice/teach-back'
import { asksForHelp, asksToMoveOn, classifyUtterance, hasSubstance, type UtteranceKind } from '@/lib/voice/utterance'
import type { VoiceStreamExtra } from '@/lib/voice/turn-contract'

export type PreRunStep = Extract<VoiceStreamExtra, { type: 'working' }>['step']

export type PreRunPlan = {
  /**
   * The name sent to the browser (`working` event). Two steps grade nothing and are not announced: `start`, the first step of
   * a session, and `next`, the next question or claim the student asked for.
   */
  step: PreRunStep | 'start' | 'next'
  /** The tool whose code runs, and its arguments. */
  tool: 'record_answer' | 'assess_explanation' | 'next_claim' | 'record_check' | 'get_next_question' | 'get_concept_to_explain'
  input: Record<string, unknown>
  /** A guided-reading reveal asks the server's own check question (the coach has not chosen one). */
  autoCheck?: boolean
}

export type PreRunFacts = {
  style: CoachStyle
  language: string
  utterance: string
  /** The coach state after this turn's utterance was stored (`beginVoiceTurn`). */
  state: CoachState
  /** Oral quiz: the question put last already has an answer recorded. */
  currentAnswered: boolean
  /** What the coach said last, as the student heard it: the question of a new example is those words. */
  lastCoachText: string
  /** The audited prompts are on (PROMPTS_V2, area voice): a second request to be told runs the assessment that explains. */
  v2?: boolean
}

/**
 * v2: the first step of a session, run before the model's first call. Every session with tools opens the same way (the
 * start message used to tell the model to call this tool, and the student waited for two model calls before the first
 * word). Each of these returns the same thing when the model asks for it again before the student has answered.
 */
export function planStart(style: CoachStyle): PreRunPlan | null {
  if (style === 'oral_quiz') return { step: 'start', tool: 'get_next_question', input: {} }
  if (style === 'teach_back') return { step: 'start', tool: 'get_concept_to_explain', input: {} }
  if (style === 'guided_reading') return { step: 'start', tool: 'next_claim', input: {} }
  return null
}

/** Every third question (index 2, 5, 8) asks "How sure are you?" before it is recorded; see the quiz rules in coach-prompt.ts. */
export const asksConfidence = (questionIndex: number): boolean => questionIndex % 3 === 2

const isEnglish = (language: string) => /^en(\b|-|_|$)/i.test(language.trim()) || language.trim() === ''

/** The step to run before the model speaks, or null when the model should decide (see the file comment). */
export function planPreRun(facts: PreRunFacts): PreRunPlan | null {
  const { style, state, utterance } = facts
  if (!utterance.trim()) return null
  const kind: UtteranceKind = classifyUtterance(utterance)
  // Before the language check: the Next question button sends its English words in a session of any language.
  if (kind === 'control' && asksToMoveOn(utterance)) return planMoveOn(facts)
  if (!isEnglish(facts.language)) return null
  // v2: the second time a student asks to be told on an idea, the assessment runs and answers with the explanation
  // (teach-tools.ts `told`); the first time the coach puts them off once, with no step.
  if (facts.v2 && style === 'teach_back' && asksForHelp(utterance)) {
    const conceptId = state.teach.current
    const concept = conceptId ? state.teach.concepts[conceptId] : undefined
    if (!conceptId || !concept || concept.outcome || concept.exampleAsked || state.teach.askedTurn < 0) return null
    return (concept.helpAsked ?? 0) >= HELP_ASKS_BEFORE_TELLING ? { step: 'assess', tool: 'assess_explanation', input: { concept_id: conceptId } } : null
  }
  if (kind !== 'answer' && kind !== 'idk') return null

  if (style === 'oral_quiz') {
    const index = state.quiz.current
    if (index < 0 || state.quiz.askedTurn < 0 || facts.currentAnswered) return null
    // An "I don't know" has no confidence to ask for; any other answer to such a question waits for the coach's extra question.
    if (kind !== 'idk' && asksConfidence(index)) return null
    if (!heardSince(state, state.quiz.askedTurn).trim()) return null
    return { step: 'record_answer', tool: 'record_answer', input: { question_index: index, ...(kind === 'idk' ? { idk: true } : {}) } }
  }

  if (style === 'teach_back') {
    const conceptId = state.teach.current
    const concept = conceptId ? state.teach.concepts[conceptId] : undefined
    if (!conceptId || !concept || concept.outcome || state.teach.askedTurn < 0) return null
    if (!hasSubstance(utterance, kind)) return null
    if (!heardSince(state, state.teach.askedTurn).trim()) return null
    if (concept.exampleAsked) {
      const question = facts.lastCoachText.trim().slice(0, 1000)
      return question ? { step: 'record_check', tool: 'record_check', input: { concept_id: conceptId, question } } : null
    }
    return { step: 'assess', tool: 'assess_explanation', input: { concept_id: conceptId } }
  }

  if (style === 'guided_reading') {
    const guided = state.guided
    if (guided.askedTurn < 0 || !heardSince(state, guided.askedTurn).trim()) return null
    // The prediction: "no idea" is an honest one, so an "I don't know" reveals the claim too.
    if (guided.stage === 'predicting') return { step: 'reveal', tool: 'next_claim', input: { reveal: true }, autoCheck: true }
    if (guided.stage === 'taught' && guided.checkQuestion) {
      return { step: 'record_check', tool: 'record_check', input: { claim_index: guided.index, ...(kind === 'idk' ? { idk: true } : {}) } }
    }
  }
  return null
}

/**
 * "Next" (said, or the Next question button): the app fetches the next question or claim, so moving on is one model call
 * and does not wait on the model choosing the tool. Oral quiz: only once the question on the board has its answer recorded,
 * because get_next_question serves the first question with no answer (before that, "next" is the model's to handle as a
 * skip). Guided reading: in any stage once a claim was asked, as the coach rules say to skip a claim with next_claim and
 * no arguments. Teach-back has no step for moving on that does not grade, so the model handles it.
 */
function planMoveOn(facts: PreRunFacts): PreRunPlan | null {
  const { style, state } = facts
  if (style === 'oral_quiz') {
    return state.quiz.current >= 0 && facts.currentAnswered ? { step: 'next', tool: 'get_next_question', input: {} } : null
  }
  if (style === 'guided_reading') {
    return state.guided.askedTurn >= 0 ? { step: 'next', tool: 'next_claim', input: {} } : null
  }
  return null
}

// ---------------------------------------------------------------------------------------------- the model's side

/** Keeps a result from closing its own tag. */
const safe = (json: string) => json.replace(/<\/app_result/gi, '<\\/app_result')

/**
 * The student's words with any `<app_result` or `</app_result` tag defused, so speech cannot pass for a result from the
 * app (prompt audit L3). Used only with PROMPTS_V2 on.
 */
export const neutralizeAppResultTags = (text: string): string => text.replace(/<(\/?app_result)/gi, '&lt;$1')

/** The name the model knows a planned step by: with v2 the checks are record_example_check (teach-back) and record_claim_check (guided reading). */
export const appResultStep = (plan: Pick<PreRunPlan, 'tool' | 'input'>, v2: boolean): string =>
  v2 && plan.tool === 'record_check' ? ('claim_index' in plan.input ? 'record_claim_check' : 'record_example_check') : plan.tool

/** The same for teach-back's example check when it is named directly (the eval's parity fixture). */
export const exampleCheckStep = (v2: boolean): string => appResultStep({ tool: 'record_check', input: {} }, v2)

/** The text block that carries a step's result to the model, after the student's words. */
/** `step` is the tool name the model knows the step by (v2 names the two checks apart; see `appResultStep`). */
export function appResultBlock(tool: PreRunPlan['tool'], output: Record<string, unknown>, step: string = tool): VoiceBlock {
  return { type: 'text', text: `<app_result step="${step}">${safe(JSON.stringify(output))}</app_result>` }
}

const APP_RESULT = /<app_result step="/

const textOfBlocks = (message: VoiceMessage): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text as string)
        .join('')

/**
 * True when the stored conversation ends with a student message that already carries a result: the turn failed after its
 * step ran, and this is the student trying again. The step is not run twice; the model answers with the result it has.
 */
export function endsWithAppResult(history: readonly VoiceMessage[]): boolean {
  const last = history[history.length - 1]
  return !!last && last.role === 'user' && APP_RESULT.test(textOfBlocks(last))
}

/** The student's message with the step's result added after their words. */
export function withAppResult(messages: readonly VoiceMessage[], block: VoiceBlock): VoiceMessage[] {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return [...messages]
  const blocks: VoiceBlock[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content
  return [...messages.slice(0, -1), { role: 'user', content: [...blocks, block] }]
}

/** What the coach said last: the text of the last assistant message, without the note of an interruption. */
export function lastCoachText(history: readonly VoiceMessage[]): string {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === 'assistant') return textOfBlocks(history[i]).replace(/\s*\[The student interrupted[^\]]*\]\s*$/, '').trim()
  }
  return ''
}
