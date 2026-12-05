/**
 * Checks that may end "not exercised": the model's answer did not give them the thing to check (a reply with no
 * citation, a quiz with no choice question), so the check could not look. Each line names the check and why it can
 * depend on the model. A run counts its not-exercised checks and fails when one is not listed here, so a check that
 * quietly stops looking shows up as a failure instead of a pass.
 *
 * Use it only where a check really depends on model output. A check that cannot look because the app or the
 * harness is broken should fail.
 */
export const NOT_EXERCISED_ALLOWED: Readonly<Record<string, string>> = {}
