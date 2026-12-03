import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The provider errors a test can stage: the mock and replay providers fail every model call with one (LLM_FAULT_FILE). */
export type FaultCode = 'LLM_UNAVAILABLE' | 'LLM_RATE_LIMITED' | 'LLM_CREDIT_EXHAUSTED' | 'LLM_AUTH_FAILED'

/** The file scripts/e2e-stack.sh points the AI service at ($E2E_RUN_DIR/llm-fault); a code in it is an outage, an empty file is none. */
function faultFile(): string {
  return join(process.env.E2E_RUN_DIR || join(process.cwd(), '..', '.e2e'), 'llm-fault')
}

/**
 * Every model call fails with `code` from now on, as the provider's would during an outage, until `endStagedOutage`.
 * An outage is a state, not a count of failed calls: work that makes several calls at once (exam grading) meets it on
 * each, so no call succeeds in the middle of it. Pair it with `endStagedOutage` in afterEach so no other test meets it.
 */
export function stageOutage(code: FaultCode): void {
  writeFileSync(faultFile(), code)
}

/** The provider answers again. The shared AI status may still say "unavailable" until it is cleared. */
export function endStagedOutage(): void {
  writeFileSync(faultFile(), '')
}
