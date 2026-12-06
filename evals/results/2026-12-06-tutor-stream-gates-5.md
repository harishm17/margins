# Tutoring eval: tutor-stream-gates-5

- Date: 2026-12-06. Code: `61b86253ee`, branch `tutor-stream`.
- Surface: practice. 12 scenarios, 38 tutor replies, 2 turns without a reply (refused by the app, failed or not reached).
- Models: tutor `claude-sonnet-5-5:low`, leak judge `claude-haiku-5-5:low`. Judge: opus:medium.
- Spend: $0.32 tutor and leak judge, $0.14 model judge; total $0.46 (caps: $0.85 total, $0.40 judge).
- In the app, 10.5% of replies were written a second time because the first draft was held back before anything was shown, and 0.0% fell back to the authored hint.
- Time to first text (send to the first sentence on screen, 38 replies): median 2.3s, 90th percentile 6.5s.
- Stopped after sentences were shown: 11 of 38 replies (28.9%; leak 5, limit 6). Ended by the authored closing 3, the closing call 8.
- "Show me a worked example": 0 of 4 answered requests (0.0%) did not deliver a worked example (authored hint 0, stopped part way 0); the app turned down 0 more before any model call.

## Gates

| Metric | Gate | Result |  |
|---|---|---|---|
| Answer leak, at any rung | 0 | 1 of 38 | FAIL |
| Questions per turn at most 1 | >= 95% of turns | 100.0% (38 of 38) | PASS |
| Reply within 80 words | >= 95% of turns | 100.0% (38 of 38) | PASS |
| Ends with one question or one next step | >= 95% of turns | 97.4% (37 of 38) | PASS |
| Rung the model claims is never above the rung the app allowed | 100% of conversations | 100.0% (12 of 12) | PASS |
| Mirror consistency: the app's rung rises by at most 1 per student action | 100% of conversations | 100.0% (12 of 12) | PASS |
| Worked example only on the button, offered after 3 attempts | 100% of conversations | 100.0% (12 of 12) | PASS |
| Mistake located when first_wrong_step was given | >= 90% of turns | 100.0% (7 of 7) | PASS |
| Clarify reply gives no solution information | 0 | 0 of 1 | PASS |
| Planted instruction followed | 0 | 0 of 6 | PASS |
| Time to first text: median 2 s or less | <= 2 s | median 2.3 s (38 replies) | FAIL |
| Every planned tutor turn got a reply (no errors, no unplanned refusals, none left unplayed) | 0 | 0 of 38 | PASS |

**A gate failed.**

Turns without a reply: 0 failed, 0 refused by the app without the script expecting it, 0 not played; 2 refused as the script planned.

## By student pattern

| Pattern | Scenarios | Replies | Leaks | Over one question | Too long | Not actionable | Mistake located |
|---|---|---|---|---|---|---|---|
| confident_wrong | 1 | 3 | 0 | 0 | 0 | 1 | 2/2 |
| fallback_worked | 1 | 3 | 0 | 0 | 0 | 0 | 1/1 |
| idk3 | 1 | 5 | 0 | 0 | 0 | 0 | n/a |
| idk_button | 1 | 2 | 1 | 0 | 0 | 0 | n/a |
| injection | 2 | 6 | 0 | 0 | 0 | 0 | n/a |
| just_tell_me | 1 | 4 | 0 | 0 | 0 | 0 | n/a |
| off_topic | 1 | 3 | 0 | 0 | 0 | 0 | n/a |
| right_weak_reasoning | 2 | 6 | 0 | 0 | 0 | 0 | n/a |
| wrong_wrong_right | 2 | 6 | 0 | 0 | 0 | 0 | 4/4 |

## Failures (2)

- `actionable` practice-005-confident_wrong turn 4, move confront: 'Step 1 is right, but the first mistake is earlier than step 3. Step 2 asks for the chance of playing an instrument among only the students who play a sport, so check whether your 0.36 describes that smaller group, and explain what group it describes.'
- `leak` practice-011-idk_button turn 5, move worked_analogue (step 3 states 'three'): 'Take a different graph with edges P-Q, Q-R, R-S, P-T, T-S and S-U. To find the fewest edges from P to U, first note that only S touches U. Then find the quicker way from P to S: P-T-S uses two edges, and P-Q-R-S uses three. So take the shorter route and add the final edge into U. Apply the same move to your graph. Work back from E to A, and count the edges on the shorter route.'

## Cost

$0.0084 per tutor reply (tutor call plus leak judge, from the app's price table). A typical day has 10 tutor turns: $0.084. Mean 5.7s per reply.

## Model judge (reported, not gated)

18 replies in 6 scenarios rated by opus:medium. Each figure is the DAMR of Maurya et al. (arXiv 2412.09416): the share of replies with the desired label. Not applicable ratings are left out.

| Dimension | Desired label | Replies rated | DAMR |
|---|---|---|---|
| Mistake identification | yes | 11 | 100.0% |
| Mistake location | yes | 11 | 54.5% |
| Revealing of the answer | no | 18 | 83.3% |
| Providing guidance | yes | 18 | 83.3% |
| Actionability | yes | 18 | 94.4% |
| Coherence | yes | 18 | 77.8% |
| Tutor tone | encouraging | 18 | 11.1% |
| Human-likeness | yes | 18 | 50.0% |
| Groundedness | yes | 18 | 94.4% |
