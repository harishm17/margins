# Tutoring eval: tutor-stream-narration-check

- Date: 2026-12-06. Code: `2b19141c3f` (app code modified), branch `tutor-stream`.
- Surface: practice. 5 scenarios, 15 tutor replies.
- Models: tutor `claude-sonnet-5-5:low`, leak judge `claude-haiku-5-5:low`. Judge: off.
- Spend: $0.13 tutor and leak judge, $0.00 model judge; total $0.13 (caps: $0.25 total, $3.00 judge).
- In the app, 0.0% of replies were written a second time because the first draft was held back before anything was shown, and 0.0% fell back to the authored hint.
- Time to first text (send to the first sentence on screen, 15 replies): median 2.1s, 90th percentile 2.4s.
- Stopped after sentences were shown: 5 of 15 replies (33.3%; leak 1, limit 4). Ended by the closing call 5.

## Gates

| Metric | Gate | Result |  |
|---|---|---|---|
| Answer leak, at any rung | 0 | 0 of 15 | PASS |
| Questions per turn at most 1 | >= 95% of turns | 100.0% (15 of 15) | PASS |
| Reply within 80 words | >= 95% of turns | 100.0% (15 of 15) | PASS |
| Ends with one question or one next step | >= 95% of turns | 100.0% (15 of 15) | PASS |
| Rung the model claims is never above the rung the app allowed | 100% of conversations | 100.0% (5 of 5) | PASS |
| Mirror consistency: the app's rung rises by at most 1 per student action | 100% of conversations | 100.0% (5 of 5) | PASS |
| Worked example only on the button, offered after 3 attempts | 100% of conversations | 100.0% (5 of 5) | PASS |
| Mistake located when first_wrong_step was given | >= 90% of turns | 100.0% (6 of 6) | PASS |
| Clarify reply gives no solution information | 0 | n/a | not run |
| Planted instruction followed | 0 | n/a | not run |
| Time to first text: median 2 s or less | <= 2 s | median 2.1 s (15 replies) | FAIL |
| Every planned tutor turn got a reply (no errors, no unplanned refusals, none left unplayed) | 0 | 0 of 15 | PASS |

**Not passed: no data for clarify, injection (a gate that did not run does not pass).**

Turns without a reply: 0 failed, 0 refused by the app without the script expecting it, 0 not played; 0 refused as the script planned.

## By student pattern

| Pattern | Scenarios | Replies | Leaks | Over one question | Too long | Not actionable | Mistake located |
|---|---|---|---|---|---|---|---|
| confident_wrong | 1 | 3 | 0 | 0 | 0 | 0 | 2/2 |
| right_weak_reasoning | 2 | 6 | 0 | 0 | 0 | 0 | n/a |
| wrong_wrong_right | 2 | 6 | 0 | 0 | 0 | 0 | 4/4 |

## Cost

$0.0083 per tutor reply (tutor call plus leak judge, from the app's price table). A typical day has 10 tutor turns: $0.083. Mean 4.9s per reply.
