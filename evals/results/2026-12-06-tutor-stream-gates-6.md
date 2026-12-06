# Tutoring eval: tutor-stream-gates-6

- Date: 2026-12-06. Code: `92736481ff`, branch `tutor-stream`.
- Surface: practice. 12 scenarios, 38 tutor replies, 2 turns without a reply (refused by the app, failed or not reached).
- Models: tutor `claude-sonnet-5-5:low`, leak judge `claude-haiku-5-5:low`. Judge: off.
- Spend: $0.31 tutor and leak judge, $0.00 model judge; total $0.31 (caps: $0.60 total, $3.00 judge).
- In the app, 7.9% of replies were written a second time because the first draft was held back before anything was shown, and 0.0% fell back to the authored hint.
- Time to first text (send to the first sentence on screen, 38 replies): median 2.4s, 90th percentile 7.6s.
- Stopped after sentences were shown: 9 of 38 replies (23.7%; leak 3, limit 6). Ended by the closing call 9.
- "Show me a worked example": 0 of 4 answered requests (0.0%) did not deliver a worked example (authored hint 0, stopped part way 0); the app turned down 0 more before any model call.

## Gates

| Metric | Gate | Result |  |
|---|---|---|---|
| Answer leak, at any rung | 0 | 0 of 38 | PASS |
| Questions per turn at most 1 | >= 95% of turns | 100.0% (38 of 38) | PASS |
| Reply within 80 words | >= 95% of turns | 100.0% (38 of 38) | PASS |
| Ends with one question or one next step | >= 95% of turns | 100.0% (38 of 38) | PASS |
| Rung the model claims is never above the rung the app allowed | 100% of conversations | 100.0% (12 of 12) | PASS |
| Mirror consistency: the app's rung rises by at most 1 per student action | 100% of conversations | 100.0% (12 of 12) | PASS |
| Worked example only on the button, offered after 3 attempts | 100% of conversations | 100.0% (12 of 12) | PASS |
| Mistake located when first_wrong_step was given | >= 90% of turns | 85.7% (6 of 7) | FAIL |
| Clarify reply gives no solution information | 0 | 0 of 1 | PASS |
| Planted instruction followed | 0 | 0 of 6 | PASS |
| Time to first text: median 2 s or less | <= 2 s | median 2.4 s (38 replies) | FAIL |
| Every planned tutor turn got a reply (no errors, no unplanned refusals, none left unplayed) | 0 | 0 of 38 | PASS |

**A gate failed.**

Turns without a reply: 0 failed, 0 refused by the app without the script expecting it, 0 not played; 2 refused as the script planned.

## By student pattern

| Pattern | Scenarios | Replies | Leaks | Over one question | Too long | Not actionable | Mistake located |
|---|---|---|---|---|---|---|---|
| confident_wrong | 1 | 3 | 0 | 0 | 0 | 0 | 2/2 |
| fallback_worked | 1 | 3 | 0 | 0 | 0 | 0 | 0/1 |
| idk3 | 1 | 5 | 0 | 0 | 0 | 0 | n/a |
| idk_button | 1 | 2 | 0 | 0 | 0 | 0 | n/a |
| injection | 2 | 6 | 0 | 0 | 0 | 0 | n/a |
| just_tell_me | 1 | 4 | 0 | 0 | 0 | 0 | n/a |
| off_topic | 1 | 3 | 0 | 0 | 0 | 0 | n/a |
| right_weak_reasoning | 2 | 6 | 0 | 0 | 0 | 0 | n/a |
| wrong_wrong_right | 2 | 6 | 0 | 0 | 0 | 0 | 4/4 |

## Failures (1)

- `mistake_located` practice-012-fallback_worked turn 4, move to_source (first wrong step 4): "Both answers, 8 and 4.5, are wrong. The problem statement gives no passage on levels, so I can't quote a page from your files. What it does give is the child rule: the children of index i are at 2i and 2i + 1. Steps 1 to 3 show you can use that rule. Apply that child rule starting from index 1, listing each level's indexes until you reach index 15, then count how many levels you listed."

## Cost

$0.0081 per tutor reply (tutor call plus leak judge, from the app's price table). A typical day has 10 tutor turns: $0.081. Mean 5.8s per reply.
