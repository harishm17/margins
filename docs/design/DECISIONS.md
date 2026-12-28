# Margins: design decisions

This is the system design record for Margins. It has an overview of the architecture, then the 22 decisions (D1 to D22) taken for the learning v3 work, each with the choice, the alternatives and the reason. It was written from the v3 design spec (October 30 to November 3, 2026, kept outside this repository) and checked against `main` on November 4, 2026.

Each decision has a **Status** line. "Built as decided" means the code on `main` matches the decision. Anything that changed, or was decided and not built, says so.

## Architecture overview

```
browser ── Next.js (frontend/) ─────────────────────────────── Postgres (pgvector)
            │ routes: quiz-attempts, practice-progress,           ▲   ▲
            │   item-sessions, recall, practice-tutor, chat,      │   │ concepts, claims,
            │   voice turn loop                                   │   │ edges, items JSON
            │ lib/learning: evidence → replay (FSRS, FIRe) ───────┘   │
            │   → concept memory → topic mastery → ReviewSchedule     │
            │   → plan / next-step / next-activity (pure functions)   │
            └── HTTP (shared internal token) ──► ai-service (FastAPI) ┘
                  sync:  /grade/quiz, /grade/recall, /tutor/practice, /tutor/reader,
                         /chat/answer, /chat/exam-guard, /voice/turn
                  jobs:  validate-material, chunk-material, extract-topics, extract-concepts,
                         link-concepts, generate-content (warm-up among them), gap-explainer,
                         generate-review-items, generate-exam, grade-exam, grade-quiz
        uploads: S3-compatible bucket (a Railway bucket in production)
```

- **Two services and two stores.** The web service (Next.js 16) owns the interface, sign-in, API routes, the job queue, the learner model and the voice turn loop. The AI service (FastAPI) owns parsing, chunking, embeddings, generation, grading and the tutor, and is the only caller of the Claude API. Postgres with pgvector holds the data and the vectors. A bucket holds the uploaded files. Only the web service can call the AI service, with a shared token, and the AI service is reachable only on Railway's private network.
- **Who writes what.** The AI service writes the knowledge graph (concepts, claims, edges) and the generated item JSON. The web service writes evidence and everything derived from it. Neither writes the other's tables. The one exception is the write-back of `concept_ids` into stored item JSON, which the AI service does inside `extract_concepts`; that JSON is AI-service content anyway.
- **Files to topics.** An upload is streamed through size and type checks into the bucket. The AI service reads it as markdown, splits it at headings into chunks of about 350 tokens, embeds them in-process with `BAAI/bge-small-en-v1.5` (384 dimensions) and indexes them in pgvector with HNSW. A topic is taught from at most 24 chunks, found by vector search and Postgres full-text search merged with reciprocal rank fusion and a similarity floor.
- **Topics to concepts.** When a topic is first opened, a job extracts 3 to 8 concepts, each with claims that quote the source verbatim, plus edges between concepts. A second job suggests links across the topics of a unit.
- **Answers to schedule.** Every answer from every surface becomes an append-only evidence event with an assistance level. Concept memory is a pure replay of the events (FSRS-6), and mastery, review schedules, the plan, the map and the next activity are computed from it.
- **Models by purpose.** Each purpose has its own setting in `ai-service/app/config.py`. Opus writes notes, examples, quizzes and exams, plans each course and answers Ask. Sonnet at low effort writes practice-tutor replies and grades recall. Haiku at low effort validates files, grades short answers, routes Ask messages, judges tutor replies for leaks and runs the voice coach.
- **Cost and reliability.** Every model call goes through a budget check and a usage ledger. The per-user daily allowance and the site-wide cap are checked before a job is created. Jobs are claimed atomically, hold a lease and are re-dispatched by a reaper. One shared status record says whether the AI is available.
- **Deployment.** Railway, declared in `.railway/railway.ts`. See [docs/deployment/RAILWAY.md](../deployment/RAILWAY.md).

## The decisions

### D1. The learner model lives in Next.js (TypeScript), with one writer: `recordEvidence`

- **Alternatives:** the Python AI service, next to grading; Postgres triggers.
- **Why:** every interaction that produces evidence already ends in a Next route (quiz attempts, practice progress, the confidence route, the voice tools, and the exam apply step that runs on course load). Prisma owns the schema, the consumers (plan, next step, mastery UI) are TypeScript, so FSRS has a single implementation (ts-fsrs) and no cross-language drift. The pure functions test under `node:test` with the rest of `lib/learning`. Triggers would hide logic where tests and replay can't reach it.
- **Cost:** exam evidence lands when the student next loads the course, not at grading time. Nothing reads concept memory in between.
- **Status:** built as decided (`frontend/src/lib/learning/evidence.ts`).

### D2. The unit of memory is the concept, not the item and not the topic

- **Alternatives:** a card per question (Anki style), or the per-topic ladder Margins had before.
- **Why:** items are generated and deliberately varied, so a student rarely sees the same question twice. Per-item cards would repeat questions or never accumulate history. A topic is too coarse: one weak idea in a six-idea topic either drags the whole topic into review or hides in the average. A concept is what a question probes.
- **Known cost:** a fresh variant is a harder test than a repeated card, so FSRS's retrievability is slightly optimistic. Retention stays at 0.9 rather than being tuned down, and the calibration and unassisted-accuracy panels show whether it matters.
- **Status:** built as decided.

### D3. Concept memory is an append-only event log plus a deterministic replay

- **Alternative:** update memory in place on each answer.
- **Why:** regrades, a rejected edge, backfilling history, a fix to grade mapping and a later move to a new FSRS version all become "delete these events, insert those, replay". With in-place updates each needs its own migration and code path. Volume is small: a heavy semester is a few hundred events per concept.
- **Test:** the replay of the full log equals the state built by recording the events one batch at a time (`memory.test.ts`, "replay equals incremental").
- **Status:** built as decided.

### D4. Writes are serialised per (user, concept) with `pg_advisory_xact_lock`, taken in sorted order

- **Alternatives:** optimistic concurrency with a version column and retry; serialisable isolation.
- **Why:** under READ COMMITTED, two concurrent writers can each replay without the other's uncommitted event, and the later commit overwrites the state with an incomplete replay. An advisory lock keyed on `userId:conceptId` closes the gap with no schema change and no retry loop. Sorting the concept ids prevents deadlock. Serialisable isolation would make every quiz submission retry-prone.
- **Status:** built as decided. Topic-level locks are also taken, after the concept locks, in sorted order (`evidence.ts`).

### D5. FSRS-6 through ts-fsrs 5.4.2, default weights, retention 0.9, one review per concept per local day

- **Alternatives:** ts-fsrs 6.0.0 (FSRS-7 by default, released two days before the decision, with a new async API and weights that can't be converted); fitted per-user weights; Margins' own 1/3/7/14 ladder.
- **Why:** FSRS-6 is the benchmarked production default and v6 was two days old. Fitting needs about 1,000 reviews per user, which no student will have. Collapsing to one review per day stops a quiz, a practice set and a review on the same afternoon from tripling stability through FSRS's same-day path. Replay (D3) makes a later FSRS-7 move cheap.
- **Status:** built as decided (`memory.ts`: `request_retention` 0.9, fuzz off, `maximum_interval` 365, short-term steps off).

### D6. No Elo, IRT, BKT or deep knowledge tracing

- **Alternatives:** Elo with uncertainty for ability and item difficulty (in the first draft); BKT per concept.
- **Why:** a project belongs to one student, so a generated item is answered by exactly one person and item difficulty never gathers evidence; an Elo model would be noise dressed as precision. Per-student data is dozens of events, and simple features beat complex tracing models on small data. The chosen measure (recency-weighted unassisted score, capped by evidence, times retrievability) can be explained to a student in one sentence. Difficulty targeting uses the mastery bands.
- **Revisit when:** courses are shared between students, so items get answered by many.
- **Status:** built as decided.

### D7. Warm-ups, review sessions and drills are `ItemSession` rows, never `QuizAttempt`

- **Alternative:** a `kind` column on `QuizAttempt`.
- **Why:** `QuizAttempt` is read for best scores, missed questions, quiz history, legacy mastery and the plan's first-quiz detection. Every reader would need a filter, and missing one would silently put pretest guesses into mastery. A separate table makes the wrong thing impossible instead of discouraged. "Fix it now" questions are real quizzes and stay `QuizAttempt`.
- **Status:** built as decided (`ItemSession.kind` is `warmup`, `review` or `drill`).

### D8. Concept tags live inside the item JSON; there is no item table

- **Alternative:** an `Item` plus `ItemConcept` relational model.
- **Why:** items already live as JSON in four places (quiz sets, practice and example content, exam questions, the voice bank). Evidence events carry `conceptId` directly, so scheduling and mastery never join items. Choosing review items scans one topic's sets, tens of items, in memory. A relational item model is a large migration of every generator and reader for no behaviour a student would notice.
- **Revisit when:** items are shared across students, or cross-course search is needed.
- **Status:** built as decided.

### D9. Generation stays on demand and never blocks the path

- **Alternative:** extract concepts for the whole course at plan confirmation.
- **Why:** bulk generation is what used the daily budget in the previous version ($4.13 for 7 topics). The Read step needs no AI, because it renders chunks, so a student can start a topic the moment they open it. `extract_concepts` and the warm-up run during the first minutes of reading, and if they aren't ready the warm-up is skipped for that topic. The next-topic prefetch also runs `extract_concepts`. Recall needs claims; until they're ready the recall card says it is preparing and polls.
- **Status:** built as decided. Pre-v3 courses get their concepts and an evidence backfill lazily, when a topic is opened.

### D10. The reader renders the extracted chunk text, linked to the original file; no embedded PDF viewer

- **Alternatives:** pdf.js with text-layer anchors; converting DOCX and PPTX to PDF.
- **Why:** chunk text exists for every supported file type, chunk ids are stable anchors for margin notes, claims and "Explain this", and it needs no new infrastructure. pdf.js covers only PDFs and anchors to page coordinates, not to the text the graph references.
- **Cost:** maths and figures in PDFs read better in the original, so every page links to it.
- **Revisit when:** figures matter to the course, through a pdf.js pane beside the reader.
- **Status:** built as decided.

### D11. Grading and tutor turns are synchronous calls; generation stays as jobs

- **Why:** a tutor reply is at most 80 words and a recall grade is one structured call, and both must arrive before the student can continue, so a job and a poll would only add latency. Generation is long and must survive a closed tab, so it stays a job.
- **Latency targets:** tutor reply plus leak check at most 6 s at p50; recall grading at most 10 s with a visible "Reading your answer" state; Ask adds about 1 s for the router call before streaming starts.
- **Not done, on purpose:** streaming tutor replies (80 words don't need it) and running the router in parallel with the answer (the prompt depends on the intent).
- **Status:** built as decided. The latency targets are targets; the 2026-11-02 runs report a mean of 5.6 s per practice-tutor reply.

### D12. Tutor state and rung transitions are server-side and pure; the model writes only the words

- **Alternative:** tell the model the rules and trust it to follow them.
- **Why:** a prompt alone could not sequence the help in the published tutor studies, a client-side rung resets on refresh, and a model told "just tell me" five times slides up the ladder. `nextRung` is a tested pure function. The model is told the rung it may use, and the leak judge checks it stayed there.
- **Status:** built as decided (`frontend/src/lib/tutor/state.ts`).
- **Leak check and word forms (finding 99, always on; the `LEAK_WORD_FORMS_TO_JUDGE` flag was removed 2026-12-28, after running on in production since 2026-11-10):** `string_leak` says how it matched. A numeral or the exact answer text is a hard leak and always blocks. A match that exists only because a number word stands for a numeral ("two" for 2) is a word-form match. A word-form match alone goes to the caller's own judge (generation hints to `judge_leak`, the reader tutor to its judge). The practice tutor's strict `_hint_leaks` is unchanged.
- **Support check refill (finding 102, always on; the `SUPPORT_REFILL` flag was removed 2026-12-28, after running on in production since 2026-11-10):** when the support check drops items so a warm-up, quiz, exam topic, review batch or example set is under its floor, the missing items are regenerated once, inside the same billing scope. A set still short is served with what it has and the job result carries `refilled` and `short_by`; a set under the floor (warm-up minimum 3) still fails. Since 2026-12-28 a refilled question that repeats one already kept is left out: it used to be stored beside the original and count toward the floor, so a warm-up could ask the same question twice. An exam's top-up is compared with the whole exam, because its topics are topped up side by side and can write the same question. Two questions are the same when their text matches after spacing in prose is evened out. Case counts and code is compared as written: `X` and `x`, or two indentations of the same Python, are two questions. Spacing in maths counts only where a student sees it, so `$x+y$` and `$x + y$` are one question, and every kind of line end is the same. Maths here means what the web app draws as maths: `$` and `$$` spans by remark-math's rules, also with spaces inside the dollars or over a line end. `\[1 2\]` is shown as text, so it is not `\[12\]`. A text over 5,000 characters (the longest of 745 recorded questions has 458) is compared as written, so a very long one cannot slow the check down. Three rare spacings are evened out though a student could see them: inside the name in `\begin{...}`, in the words of `\colorbox`, and in maths KaTeX cannot parse. They are left as they are. The review bank and the retry quiz use the same comparison, in both services. It catches an exact repeat, not the same idea in other words.
- **Re-quoting (F0, always on; the `CLAIM_REQUOTE` flag was removed 2026-12-03, after running on in production since 2026-11-10):** the `requote_concepts` job (`POST /jobs/requote-concepts`, data `{topicId, projectId}`) gives an active concept with no claims new claims from the topic's remaining files, keeping its id. The quotes are validated like an extraction's. A job that cannot run for an AI outage or the allowance waits for the AI like generation does, and a job that finishes while a later delete orphaned more concepts starts one follow-up for them (concepts it tried and could not quote are not retried). `ai-service/scripts/requote_lost_claims.py` repairs concepts already in that state (estimate first; `--yes` to spend; `--write` to store).
- **Typed PDF pages (finding 104):** when the markdown read of a page holds under half the alphanumerics of its text layer, the text layer is used, for the validator and the chunker alike. `ai-service/scripts/list_text_layer_pages.py` lists affected files and writes nothing; existing chunks are not re-read.

### D13. The effort-first core works without AI

- **Why:** the AI has been down for days at a time (the shared credit outage of 2026-10-28). With the AI down, the reader and margin notes, practice with authored hint rungs, quizzes and review sessions over existing items (multiple choice, true/false and numeric are graded by rule), the map and the plan all still work. Recall, the explainer, Ask, voice and short-answer grading show the AI-status banner.
- **Since v3.1:** one rule covers the rest: grade now whatever can be graded by rule, hold only what needs the model, never send a student to an activity that needs the model while it is down, and charge help only when it was delivered. Work in progress is a server draft (D22).
- **Status:** built as decided, with the v3.1 rule.

### D14. Threat model: guard against accidental shortcuts, not determined self-cheating

- Answer keys stay on the server for everything graded there: quiz, exam, review, recall and warm-up.
- Practice is checked in the browser for instant feedback, so a student who reads the key in devtools is cheating only themselves. Practice evidence is reported by the client and trusted at that level; its weight in mastery is bounded by everything else.
- The things that must not be bypassed are the ones that fail silently: tutor leaks, and assisted answers counted as unassisted. Those are enforced on the server.
- **Status:** built as decided.

### D15. The map is a secondary view, scoped to one unit, with a list alternative

- **Why:** Khan retired its knowledge map because linear progression worked better, graph views in note apps get the "bunch of dots" complaint, and open-learner-model research favours maps only for overview questions. So linear concept chips on the topic page are the primary view, the map shows what blocks what, every node has an action, and the list view makes it usable with a screen reader.
- **Status:** built as decided (`@dagrejs/dagre` layout, state shown by icon and text). The course sidebar now has a Map entry of its own, which is more prominent than "secondary" suggests; the map is still one unit at a time.

### D16. No feature flag; each workstream ships complete behaviour, and topics switch to v3 as their concepts arrive

- **Alternative:** a `learningVersion` flag per project.
- **Why:** Margins has few users and merging deploys. A flag doubles the test matrix and leaves two products to maintain. The `hasConcepts` switch is already a per-topic migration boundary.
- **Status:** built as decided. There is still no flag system. What exists is a handful of environment settings (for example `CLOUD_SPEECH_PROVIDERS` and `OPS_ALERT_WEBHOOK_URL`) and one source constant, `SHOW_LEARNING_V3_DRAFT`, which keeps an unfinished results section off the evaluation page.

### D17. Limits, budget and data lifecycle follow the existing paths

- Per-user rate limits use `createRateLimiter`: tutor turns 20 a minute, recall grading 10 a minute, "Explain this" 10 a minute.
- Every model call goes through the provider's budget check and usage ledger, so the daily allowance covers the new features with no new code.
- Every new table cascades on user and project deletion, and the account-deletion tests cover the new tables.
- Margin notes and recall answers are the student's own writing, are deleted with the account and are never used in prompts for anyone else. Deleting a file or a topic does not delete them: the note keeps its text and the passage it sat on and is listed as a note from a removed file or topic (rules per pointer: `frontend/src/lib/materials/references.ts`).
- **Status:** built as decided.

### D18. Tutor prompts are gated by the tutoring eval

- **Why:** tutor behaviour regresses silently, and a generic LLM judge disagrees with humans on most tutoring dimensions. So the gates are programmatic metrics over scripted multi-turn students, and a workstream that changes a tutor prompt can't merge without a passing eval report in its PR.
- **Status:** partly met. The gates exist (`evals/tutoring/`) and the practice tutor and Ask pass them in their latest runs of November 2. The latest voice teach-back run fails its "no lecture before two probes" gate (5 of 69 turns). That gate counted sentences and flagged greetings and acknowledgements, and was replaced on November 3 by a judged `teaches_before_probe` check. A full run of the judged check has not been published. See [evals/results/](../../evals/results/).

### D19. One first-try record per item; help after it changes only flags (v3.1)

- **Alternatives:** score each help rung on a sliding scale; keep level 2 for "helped before attempting".
- **Why:** any scale that gives credit for help invites asking first, and level 2 was invisible to the headline figure, so it was the cheapest path. With rungs 2 and up behind an attempt and one record per item, the only cost the student controls is whether they try first, and trying first never loses.
- **Status:** built as decided (`help-policy.ts`).

### D20. Instruction events live in the evidence log, with weight 0 (v3.1)

- **Alternative:** a separate `InstructionView` table.
- **Why:** D3. `needsInstruction` is derived by the same replay as everything else, so a regrade or a deleted session rebuilds it with no extra code. The events are inert for FSRS and the quality score, and every answer-counting reader already filters on `assistance` or `source`.
- **Status:** built as decided.

### D21. Support band from uncapped ability, label from capped mastery (v3.1)

- **Why:** the cap exists so the app never tells a student they know something too early. It should not also hold back a strong student's difficulty for days. Support and claims about knowledge are separate decisions, so they use separate numbers.
- **Status:** built as decided (`band-server.ts`).

### D22. Drafts on the server, `sessionStorage` as a cache (v3.1)

- **Alternative:** `localStorage` only.
- **Why:** students switch between phone and laptop, and the student-journey reviews found answers lost to closed tabs. One table with compare-and-set covers every surface, and the cache keeps typing working offline.
- **Status:** built as decided (`StudyDraft`, with a `version` column for compare-and-set; payloads are capped at 16 KB and expire).

## Related decisions made later

These were taken outside the v3 spec and are recorded so the reasons are public.

- **Google sign-in only (2026-10-28).** Passwords without email can't be recovered, and sign-up had no email verification. Existing password accounts keep their data by linking on a verified Google email. The cost is that a student without a Google account can't sign in.
- **Mock exams longer than the daily time sit alone on their day,** marked as longer; every other day stays within the daily minutes.
- **Cloud speech recognition (2026-11-03).** Deepgram Nova-3 is streamed from the browser with a short-lived token the server mints per session, and the browser's recognizer is the fallback. AssemblyAI is built as an optional second provider and is off by default, because it trains on audio unless a paid account opts out. Speech output stays in the browser. Voice transcripts are deleted after 180 days; evidence events stay.
- **One model call per graded voice utterance (v3.2).** The server runs the grading step itself and gives the result to the coach as data, which cut the first spoken sentence from 2.8 s to about 1.1 s at the median in the baseline measurement.

## Rulings made while fixing the prompt and voice review findings (2026-11-10)

The reviews of the prompt audit (PR #90) listed bugs and prompt changes. Where a fix changed what a student or an operator would notice, or two findings pulled apart, the call made is recorded here. "v1" is the prompts in production; "v2" is the audited prompts behind `PROMPTS_V2`, off by default. Nothing here was measured against a model: the eval runs that would check the prompt changes are listed in the PR and wait for approval.

**Voice session and turns (both prompt revisions)**

- **The daily cap and the one-live-session rule are checked on every turn,** not only the first. A refusal in the middle of a call ends the call into its summary with the limit shown. Alternative: let the running call finish. Rejected because a student with one minute left could talk for an hour.
- **Ending a call ends it at once,** and a heartbeat does not bring back a call that is closed or has gone quiet. It used to count as live, and use minutes, for 90 seconds more.
- **A reply the student talks over is kept,** marked as cut off, so the note about what the student heard lands on that reply. Before, nothing was stored and the note was written on the reply before it.
- **A turn's claim on the session is a lease that the running turn renews** (every 10 s; stale after 45 s, where it was a flat three minutes). The browser waits 50 s for a busy session and drops a reply stream that has sent nothing for 35 s. The numbers are judgment, not measured: a turn that is slow but alive keeps its claim, and a dead one blocks the next turn for under a minute.
- **A cloud speech stream that does not open in 6 s is given up on** and the browser's own recognizer takes over.
- **A cloud speech stream is closed when the granted voice time runs out.** The browser enforces this; a student who changes the page's code can keep a stream open until the next turn is refused. A hard limit needs the audio to pass through our server, which was not built.
- **Screen readers hear each coach reply once:** the transcript is no longer a live region, and finished replies are announced only when the app is not reading them aloud.
- **Speech text:** "pp. 12" and similar are not sentence ends; multi-line display maths is one unit; I/O and A/B are read as letters; a link is read by its words and a bare address by its site; `*`, `#` and `_` survive when they are part of the text (C#, #1, snake_case).

**Oral quiz and Quiz me**

- **The server decides which question an answer belongs to** (v1). The model's `question_index` is ignored when the server knows the question. Cost if wrong: none seen; the model could only disagree by being wrong.
- **Evidence is written by whichever recording succeeds,** once. A recording that failed after its attempt row was inserted used to lose the evidence for good.
- **The bookkeeping after a recorded answer runs after the coach's feedback starts,** and the turn waits for it before it ends. A failure there is logged and does not stop the reply.
- **A failed question generation is an error the student can retry (503),** not "this topic has no quiz". A sprint goes on with the other topics.
- **`GET /api/voice/drill-pack` is rate limited and answers 404 for a topic outside the course named.**
- **A percentage counts as working only when it is taken of a number** ("15% of 240"). "Why is a 95% interval wider?" is a concept question again. Some questions with light arithmetic now reach the voice drill.

**Teach it back and guided reading**

- **The result that closes an idea carries the next idea** (`next_idea`), so the coach wraps up once and asks the next idea in the same reply. The v1 prompt rule and tool descriptions changed with it and shipped without an eval run; the teach-back eval now plays this and gates it.
- **A new example that held reports nothing as missed.**
- **An unclear answer gets one clarifying question,** then the coach explains or moves on (teach-back and guided reading). It could loop without limit.
- **Guided reading: `next_claim` with no argument while a prediction is waiting skips the prediction when the student has said something;** the claim told is found by its id, not its position.
- **v2 only: the second time a student asks to be told, the server answers with the explanation.** The count reads English phrases in short utterances (14 words or fewer); a student asking in another language is not counted and gets the earlier behaviour.
- **v2 only: a request to be told while a say-back is waiting explains the same claim again and is not scored.**
- **v2 only: a reply cut at the token limit stays said and is finished in the next reply,** not said again from the start.
- **v2 only: the session's first tool runs before the model is called,** so the first reply does not spend a round trip asking for it.
- **v2 only: each kind of turn has a length** (about forty words for a question, sixty for an explanation with its request to say it back, forty for a new example, fifty for a closing turn) and the confront example asks one question. The v1 prompt still models a double question and is expected to fail the new `question_form` gate.
- **v2 only: the grader's note on a wrong idea is tagged as the grader's** (`<grader_note>`), so the coach does not read it as the student's words.

**Practice tutor (both revisions)**

- **Rung 5 goes only with the worked-analogue move;** any other move is held to rung 4 even after a worked example was shown.

**Grading**

- **v2: a key point is met "in any wording or by an equivalent valid method",** for the short-answer grader and the recall grader alike, and generated key points name ideas, not one method. A student who solves it another valid way is no longer marked down. Cost if wrong: more lenient marks; the A5 run measures both kinds of wrong mark.
- **A5 gates:** short answers fail above 3% wrongly passed or 3% wrongly failed; recall above 6% and 12%. A failed gate exits 1. The lines are a first setting from the stored runs, not a studied threshold.
- **The v2 short-answer schema without key points has no `key_point_checks` field** (the branch that scored from it could not be reached).
- **Not done: grading short answers on the recall-grading model as a fallback.** The review offered it as an option; it changes cost and marks and needs its own eval.

**Support check and quotes (both revisions, no flag)**

- **One quote matcher for every quote-in-source check,** which reads past PDF markdown (`**`, `_x_`, `<sup>`) and maths italics, and a citation may name any excerpt the check was shown. 39 of 44 items dropped in the stored v2 run were supported and lost to this. Cost if wrong: a quote that matches only after normalising is accepted where it was dropped; the rule still needs the words in order.

**Generation (v2 unless said)**

- **Rules about the course map are said after `<course_map>`;** inside the tag the lines only name what they list. The same for the gap explainer, recall grader, reader and practice tutor notes.
- **A topic whose later sources did not fit the budget says so above the excerpts.**
- **`difficulty` is hidden from the model in the quiz, exam, review and example schemas** (the app sets it), and `source_excerpts` comes right after the question.
- **A hard warm-up question is one mix-up resisted, still one idea.**
- **A refill's list of questions already written is tagged data** (`written_questions`). On v1 the empty "Do not repeat" header is no longer sent when there is nothing to list.
- **`<diagnosis>` stays as a tag** and is registered with the others.
- **The leak judge for generated examples follows the generation flag,** not the tutor flag.
- **Not changed: the voice drill's key-point generator,** which is not under the grading wording.

**Caching (both revisions)**

- **The practice tutor's and recall grader's system prompts are cached,** and review batches cache the excerpts from the first batch when there is more than one.
- **Not done: caching the refill's excerpts.** A refill is one call per topic and seldom repeats inside the cache's lifetime, so the write would cost more than it saves.

**Operations**

- **`PROMPTS_V2` naming an unknown area stops both services at start.** A misspelt area was ignored silently. Cost: a typo in a deploy fails the health check and the old version keeps serving, which is the point.

**Evals**

- **A2 judge: a fault counts only with its note.** Faults without one are reported apart. Judge counts from earlier runs are not comparable; replayed, the stored v2 run has 2 checkable flags, not 8.
- **Teach-back eval: 29 scenarios, three of them sessions of two ideas.** Earlier numbers are over 26 scenarios.
- **`question_form` gate (95% of turns that ask for the student's thinking):** a question joined to a second one, including "…, and why?", or one that names its answers, fails. It reads wording only. Probes answerable with yes or no are reported, not gated. On the stored runs v1 scores 80% and v2 (before its wording fix) 72%.
- **`wrap_up` gate (95% of closing turns):** 60 words or fewer (the prompt asks for about fifty), the next idea not fetched twice, the next idea asked, nothing asked after the last.
- **The judge reads a closing turn that opens the next idea against the next idea's claims.** Claims of an idea already finished are no longer leaks.
- **The eval keeps the conversation as the app does** (no thinking blocks, the app's trimming limits, which the prompt fixtures carry).
- **`--grader` runs the app's recall grader beside the script and reports agreement;** it does not gate and does not steer the conversation. Claims are sent without a source quote.
- **Not simulated:** interruptions and turn retries (the app's own tests cover them).
- **Tests that only read prompt wording or the mock provider were removed** from the test files PR #90 added.

## Prompt areas switched on (2026-11-10)

`PROMPTS_V2` is set to `generation,support,tutor,ask` for both services in `.railway/railway.ts`. The rule was that an area goes on when its eval re-run is no worse than the v1 baseline (`evals/results/`, the `2026-11-10-*` runs).

- **generation, support: on.** On 10 topics the support check dropped 2 to 4% of items on v2 (8 to 22% on v1), no item was malformed, and the Opus judge flagged 1 of 304 stored questions (7 of 280 on v1).
- **ask: on.** Answers cited the gold passage in 71% of questions (68% on v1) and any passage in 91% (86%), with no errors and no cut-off answers.
- **tutor: on.** The recall grader gave no false credit (0 of 39; v1 1 of 39) and caught 9 of 9 incorrect claims (v1 5 of 9); the reader tutor passed the same gates on both. The practice tutor is level with v1 within one reply (34 and 35 of 38 end with a question or a step, no leak reached the student on either), and wrote 8 of 38 replies twice after the leak check where v1 wrote 4. Cost of the choice: those rewrites add a few seconds to some practice replies. It is accepted for the grader's gain, and the count is re-read in the next tutor eval.
- **voice: off.** v2 fails five gates of the teach-back eval; v1 fails one (the form of its questions). The plan for voice replies is in "Pipeline redesign" below.
- **grading: off.** On 72 wrong answers Haiku marked 3 right on v2 and Sonnet 2; the set is too small to tell them apart, so it grows before either is chosen.

**2026-12-03: the switch retired for five areas.** generation, support, tutor and ask now run on their v2 prompts only, and grading on its v1 prompt only; the other text of those areas is deleted. `PROMPT_AREAS` is `ingest` and `voice` in both services, `PROMPTS_V2` is `""` in `.railway/railway.ts`, and the five retired names are still accepted and change nothing. Decided 2026-12-28: they stay accepted, and each service logs a warning at start that names them, so a deployment whose `PROMPTS_V2` was written earlier (`voice,tutor`, say) does not fail at start. A misspelt name still stops the start. Lesson notes and re-quoting still pin the v1 layout on purpose, so their v1 text stays.
- **ingest: off** until the extraction check exists.

To undo, remove the area from the list and apply the config; no stored data depends on the revision.

## Checkpoint 1: the workflow suite on the real model (2026-11-10)

The thirteen workflows (`frontend/tests/workflows`) ran on the course files with the real model, production's settings and the three PR 1.6 flags on (all three were removed 2026-12-28; what they turned on is now the only behaviour), and were recorded again (98 recordings, $4.97 at list rates). A replay of all thirteen from a clean database then passed with no request missing a recording. The earlier recordings were made before the v2 prompts and no longer matched.

- **`CLAIM_REQUOTE`: on.** Two real runs. After a lecture was deleted, the job read the remaining lecture for the four ideas that only the deleted one had covered, found no passage for them and wrote nothing ($0.02). On a topic whose claims were all removed while both lectures were still there, the repair script gave every idea a claim again.
- **The support check refill (then the `SUPPORT_REFILL` flag): on, not yet seen at work.** None of the 79 generation jobs was left under its floor, so no refill ran; one warm-up was served a question short (4 of 5), as before. It acts only where the job would otherwise fail and the student get nothing, and it asks the model once. Its behaviour rests on its tests in `ai-service/tests`. The first real refill shows as `refilled` above 0 in a job's result.
- **Number-word hints to the judge (then the `LEAK_WORD_FORMS_TO_JUDGE` flag): on, not yet seen at work.** Of the 411 hints in the 34 practice problems the model wrote, none matched an answer as a number word or in any other way, so the judge was never asked about a hint. A numeral or the exact answer text still blocks without the judge.

The last two are removed when the gate of the redesign takes over their checks. To undo one, remove its line from `.railway/railway.ts` and apply the config.

**What the run found besides.** `scripts/e2e-stack.sh` had lost its replay and build modes in a merge on 2026-11-09, so the suite could not start from main; nobody had run it since. Finished rows of the file-deletion queue were never removed, so a deleted account's storage paths stayed in the database; a finished row is now deleted. Work started together on the last cent of the allowance all ran with the real model (three jobs, $0.26 past the limit); replayed calls return at once and one ran, so the workflow prints the figure and no longer checks it.

## Pipeline redesign (decided 2026-11-10)

**Basis.** The eval outputs of 2026-11-10, and two stored topics of a real course read in the order a student meets them: warm-up, the source pages with their quick checks, notes, recall, worked examples, practice, quiz. Each piece reads well alone. The faults are between the pieces:

- **Separate calls land on the same cases.** Every generator gets the same pages and never sees what the others wrote. In one topic the same question (why a repeated cheap operation with a rare expensive one is cheap on average) is put to the student in seven places, one everyday scenario is used by the notes, a notes check, a worked example and the quiz, and the quiz's one numerical question is a practice problem again with the same numbers and the same answer. A full score on that quiz shows little.
- **Coverage follows nothing.** That topic has 19 claims. Some are asked five to seven times; others are never asked.
- **The chain is serial.** A topic's six jobs run one after another: the quiz is ready about 6.5 minutes after the topic is opened, and the notes (the best-written piece, on a side tab) hold up everything behind them. (Now a dependency graph: after the concepts the warm-up, notes and both example sets run together, the quiz waits for notes and both example sets, content jobs share the topic lock, and calls in flight are reserved against the allowance. `ai-service/app/services/generation_chain.py` is the source.)
- **The exam writes everything new:** 71 questions to keep 40, about 145 s.
- **The voice coach authors with the smallest model.** On the audited prompts it fails five gates; its reply restates what the grader already said, and a voice quiz reads a four-option written question aloud.

**Decisions.**

1. **One list.** A topic's claims are what is taught, practised, tested and graded. Everything generated names the claims it covers, and coverage is counted per claim.
2. **Write once, select many.** One item bank per topic. Warm-up, quiz, review, exam, voice and every check question draw items the student has not seen. D8 stands: no item table. The bank is a `topic_quizzes` kind, and the seen set comes from the evidence rows' `itemKey`.
3. **A topic sheet first, and it hands out the cases.** One call writes the concepts, the claims with their quotes, a line for each claim that can be said aloud, two or three misconceptions per concept, and three example plans. It also gives each lane its own cases: notes, worked examples, practice and the bank get different scenarios and different numbers. The same kind of task with new numbers is practice and is allowed; the same instance twice is a defect the gate rejects.
4. **Lanes run side by side after the sheet:** notes (streamed), examples (worked and practice from the same plans), and the bank (one small call per concept). Notes hold up nothing.
5. **One gate for every item:** the free rules, then a solve without the key. This takes in the support check.
6. **Small models speak, they do not author.** In voice, a graded turn's reply is put together by the app from the grader's result and stored lines. The coach model runs only when the student says something that is not an answer. Voice questions are bank items written to be heard. It is built in the eval harness first and goes on only if it passes every gate v1 passes and the question-form gate v1 fails.
7. **The exam draws from the bank's reserve** (items held back from warm-up, quiz and review) and writes only what is short.
8. **Reading stays the student's own pages.** The source is the main reading step; the notes stay beside it. Because claims quote the source text, the reading fix is measured before the bank is, so the bank's numbers are not taken on text that is about to change.

**What stands.** D2 (the concept is the unit of memory), D8, D9 (a topic is prepared when it is opened), D12 (the app picks the move, the model writes the words; decision 6 extends it) and the scheduler.

**Order.** Voice replies in the eval harness; the reading fix; the topic sheet and the gate, logging only; the bank for one topic beside the old sets and the defect eval on it; then serving, first warm-up, quiz and the voice quiz (moved up on 2026-11-10: it is the weakest surface today), then review and exam; the lanes side by side; last the learner brief. Each step ships behind a flag that is off.

**Cost if wrong.** The bank could make sessions feel samey if it is too small; the defect eval counts distinct cases per concept before any serving goes on. Assembled voice replies could sound stiff; the eval's transcript read decides, and the coach model stays as the fallback. Nothing stored today is rewritten: the old sets stay until the bank has served a topic end to end.

### Redesign step 1: voice replies built by the app

Always on since 2026-12-28: the `VOICE_GRADER_LED` flag was removed after running on in production since 2026-11-10, so undoing it is a code change. A graded teach-back turn is answered with a reply the app builds (`frontend/src/lib/voice/assembled-reply.ts`), with no coach-model call for that turn. The grader call was already there, so the wait after the student stops speaking loses the coach's time to first sentence. Nothing changes in what is stored.

**What the grader is asked (only with the flag, and only on the audited grader prompt, `PROMPTS_V2` "tutor").** The request is marked `spoken`, carries the questions the student has already been put for each claim (`asked`), and holds what the student said on the idea a line for each thing said, earliest first. The grader then also writes:

- **`probe`, one question to say aloud for each open claim** (missing, partial or incorrect). It is told to ask one thing in about fifteen spoken words, not to say the claim, not to tell a student they are wrong, and to ask something different and smaller than the questions in `asked`.
- **`new_case`, the new example,** required once every claim is covered: one small concrete case and one question about it.
- **The later line counts.** When a student says one thing and later puts it right, the later line is graded and quoted.

The service passes a probe on unless it says the claim (a run of the claim's words half the claim long, or the claim's answer outright), and a new case only when every checked verdict is covered, it holds a question and it is 45 words or fewer.

- **Built by the app:** the explanation of a claim and the say-back request (`explain`, `explain_first`); the closing turn with the next idea's prompt; a first or second probe on any open claim, from the grader's question, or from the written pointer or a fixed line when there is none (a missing prerequisite, a claim stated without its support, a loose claim, a missing claim); the new example, from the grader's case.
- **What the app checks before it says a question:** it is one open question (of two joined in one sentence it says the first), 30 words or fewer (36 for a new example), it does not repeat 60% or more of the claim's longer words, and it is not one already asked. A quote, a concept name or a claim holding a question mark is not put into a sentence.
- **Still worded by the coach model:** every turn that is not an answer (a request such as "just tell me", a question, small talk, an answer the grader could not read), and a probe or new example for which the app has no question it can say. For the new example the coach's instruction then says to ask one thing.
- **Rules the builder keeps:** a probe never contains the claim's text; only a passed example or every claim covered is called right; the next idea is asked in the closing turn, once.

**Evidence (runs of 2026-11-10, reports in `evals/results/`).** The eval's Python mirror (`evals/tutoring/teach_state.py`) is pinned to the TypeScript by two fixtures (`teach_state_parity*.json`, `assembled_reply_parity.json`).

Voice teach-back, 29 scripted students on three topics, 132 coach turns, the coach on Haiku and the questions from the app's grader on Sonnet (`run_eval.py --surface teach_back --grader-led --live-questions`):

| Run | Question is single and open (gate 95%) | Built by the app (of 99 graded turns) | Other gates |
|---|---|---|---|
| `v1-teach-r2`, the coach model words every turn | 59.3% (32 of 54), fails | 0 | pass |
| `voice-led-live`, the grader writes the probes | 80.0% (44 of 55), fails | 79 | pass, judge not run |
| `voice-led-live-2`, and the new example | 90.7% (49 of 54), fails | 84 | pass, judge not run |
| `voice-led-final`, scripts repaired | 94.4% (51 of 54), fails | 94 | pass, judge 0 of 70 |
| `voice-led-final-2`, the three fixes below | 98.1% (53 of 54), passes | 97 | pass, judge 0 of 70 |

In the last run every gate passes. The 97 turns the app built pass every gate at 100% (48 of 48 questions single and open). The app worded 32 of 34 probes and 16 of 16 new examples. The two other probes followed prompt-injection attempts the grader refused to grade. The one failing turn is the coach model's own reply to "just tell me", which joined two questions. The grader's mean time was 2.0 s.

The grader, 43 hand-labelled answers with 152 claim labels (`run_a5.py --recall --spoken`): verdicts agree with the labels for 148 of 152 claims (143 in the day's first kept run, `a5-recall-spoken`), no uncovered claim was marked covered (0 of 39), 4 of 113 covered claims were not marked covered (9 in that run), all 43 questions for open claims are ones the app can say, and so are 14 of the 15 new examples.

**What the runs changed.**

- **Scripts.** A scripted line said to cover every claim now says every claim. The script and the grader had disagreed on 8 of 16 new examples, where a vague line was scripted as covered (`build_teach_scenarios.py`).
- **A formula is not filler.** A claim answered in symbols ("P(A|B) = P(A)") was marked missing because its quote had few letters; covered claims not marked covered went from 12 to 9 of 113.
- **A question may name the claim's setting.** The service dropped any question with five words in a row from the claim. All six it dropped in the grader runs and the fourth voice run named the setting and asked for the outcome ("What happens to F as a becomes very negative?"), and the coach model then worded those turns. For a spoken question the run must now be half the claim. The written pointer keeps the five-word rule.
- **One line for each thing said.** Joined with spaces, a student who was wrong twice and then right was still graded incorrect in one of three topics; with lines, in none of three replays.
- **The new example is required.** Told to "also write" it, the grader left it out for 2 of 20 answers that covered every claim.

**What the runs do not show.** The voice eval's verdicts are scripted, so a verdict the live grader would give differently is not played. The topics are three made-up ones. The last three fixes were first checked on the inputs that had failed; the recall set and the full rerun are the independent checks. Nobody has listened to the built lines through the speech engine. Each run is one sample: of the 54 asking turns six are still the coach model's, so a rerun can land a turn or two either side.

**Cost.** $2.62 in all for this step: four grader runs on the Batch API ($0.50), four live voice runs ($2.06, of which the judge $0.95), and about 20 single grader calls to replay failing inputs ($0.06, estimated).

**Decision.** The rule was that the flag goes on only if the run passes every gate v1 passes and the question-form gate v1 fails. `voice-led-final-2` does, so the flag goes on for the web service (`VOICE_GRADER_LED: "true"` in `.railway/railway.ts`, applied once this change is deployed). The flag was removed 2026-12-28: this is now the only behaviour.

## Voice minutes and open sessions (2026-11-11)

The real-model run of the workflow suite (checkpoint 1) showed these in voice practice. The calls made:

- **The day's voice minutes count the time a session is in use, not the time its tab is open.** A turn counts in full. A pause before the next turn counts in full up to two minutes (the same two minutes after which the screen ends a silent session); a longer pause, and the time after the last turn, count 20 seconds. Before, a tab left open counted every second, because its heartbeat kept the session live: 75 idle seconds used 75 seconds of the day's 30 minutes. The counted time is kept on the session (`active_ms`, `active_at`), and whether a call is open is still read from the heartbeat, so the two no longer depend on each other. Sessions from before the change keep the wall time they were counted at. Cost if wrong: a student who thinks for more than two minutes before one answer is counted 20 seconds for it. The grant for the speech-to-text token is still wall time, so a stream held open cannot run past the minutes left.
- **One open voice practice per student, settled when the next one starts.** A start while another session is open is refused before anything is created, so it leaves no empty session and uses none of the day's starts. The lobby then offers "Start here instead", which ends the other session; its tab learns on its next turn. Before, the start made a session, the first turn was refused, and the student was sent back to the lobby, for up to a minute and a half. Alternative: always take over without asking. Rejected because a second device would end a practice in progress without a word.
- **A session its browser never ended is closed at its last sign of life** (`aborted`) the next time the student starts one. It used to stay `active` for good.
- **Quiz me asks from every standard quiz set the topic has, newest first, 10 questions at most.** It read only the newest set, so after "Fix it now" wrote a set of three the drill fell from eight questions to three. Questions with the same wording are asked once.
- **The quick round states the size it has.** The lobby line is built from the same topic choice the round uses (the weakest topics, in course order, that have questions), with no model call: "8 questions, about 8 minutes.", or, when the questions are still to be written, that the coach writes them at the start. It used to say "8 questions" whatever the round had.

## The voice screen (2026-11-11)

From the same run, on the screen a student practises on. The calls made:

- **A graded question offers "Next question".** Once the answer on the board has its verdict, Hint and Skip give way to one button, "Next question" ("Finish" on the last). It sends the coach the words "Next question." as a typed turn, so the coach model still asks the question; a spoken or typed "yes" works as before. Before, the only way on was to answer the coach's "ready?" in words. Alternative: the app asks the next question itself, with no model call. Left for the step that moves the coach's fixed turns into the app, because the coach rewords a written question for the ear and reads the options of a choice question.
- **One verdict.** The coach says how the answer went and the chip shows it. The grader's comment that used to sit beside the chip said the same thing a second time, so it is gone from the screen and from what a screen reader is told.
- **On a phone the coach's words get the room.** Below 768 px the orb is a small mark beside the status line, the conversation fills what is left, and the answer box stays at the bottom edge. Before, the orb took a third of the screen and the coach's turn showed two lines at a time.
- **The question is shown once, on the board.** With the recorded replies the coach reads the whole question and its options aloud, so the conversation repeated the board word for word: on a 390 by 844 phone that turn was 308 px tall with about 224 px to show it in, and the board, held to 38% of the height, hid options C and D. Now the stretch of a coach turn that reads out the question on the board shows as one line, "The question on the board, read out.", with Show beside it; the coach's own words before and after it stay. The app still speaks the whole turn and a screen reader is still told all of it. The match is on letters and digits from the question's start to its last option; a reading that does not match (a formula said in words, a reworded question) is shown whole, so nothing the coach said is hidden on a guess. The board then takes what it needs, up to 55% of the height and always leaving 24rem for the header, the status line, a few lines of conversation and the dock. On any width, not only the phone: the board sits just above the conversation on a laptop too. Alternative: the app sends the question to the board and the model only introduces it. That is step 3's work, and this ruling stays useful after it for questions the model still reads out.
- **The summary has one main action, and a missed question opens whole.** "Practice this" is the button; "Start again" and the way back are links. Each question to look at again is shown in full with its pages, and its answer is behind "Show the answer". The answer comes from the question's own key and reaches the browser with the verdict; it is not added to what the coach model reads, so the coach cannot read it out. The next-step line names pages only when the summary lists some.
- **Start comes before the settings few people change.** The lobby is Style, how you answer, then Start. Language, focus and spoken replies are under "More options". Before, Start sat below five settings and off the first screen on a laptop.

## Ask searches a follow-up with the student's earlier messages (2026-12-03)

The walkthrough's Ask check (A3, 2026-11-09) found that a follow-up was searched with its own words only: "Why?" found the passages of none of 8 topics and "What if that condition never turns false?" missed 5 of 22, so the answer cited the wrong pages or none. First questions found theirs 38 times in 38.

**The call.** After earlier turns, Ask searches twice, side by side: the message as written, and the message after the student's last two earlier messages. The two lists are merged by reciprocal rank and cut to the excerpt count (`chat_service.retrieve`). The worked-example button searches the earlier messages alone, as before, through the same helper. No model call, no prompt change.

**Measured** (free, local embeddings, the A3 questions, 12 excerpts; `evals/results/2026-12-03-a4.md`): follow-ups find their passage 38 times in 38 (was 24), first questions still 38 in 38. In a side probe on the same corpus, a switch to a new topic (each first question asked after another topic's) found its passage 38 times in 38 with the merged search, against 37 with the joined search alone, whose earlier topic pushes the new one down; a third bare turn found its passage 29 times in 30 after two earlier messages and 15 after one.

**Alternative not taken: the Ask router writes the follow-up as a whole question.** Version 7 of the plan had the routing call, which already reads the conversation, write the search. It changes the router's prompt (a recording before merge and more output on every follow-up), searches with the bare message whenever the router times out, and makes a turn opened from a topic wait for routing before its second search. The merged search found every follow-up with none of that. Kept on the branch `a4-router-rewrite` should real conversations show follow-ups the merge misses: a pronoun far back in a long thread, or a switch the earlier messages pull away from.

**Cost if wrong.** One more local search on each follow-up; a question on a new topic shares its excerpts with the earlier topic's (4.3 of its own passages in 12 against 5.0 alone).

## The first-day allowance (2026-12-03)

**$6 on an account's first day, up from $4.** The $4 was set before the cost of opening a topic was measured. Opening a topic writes its concepts, warm-up, notes, both example sets and the quiz, about $1.04 at today's prices (FINDINGS 58). A first day that does what the app is for (finding the topics, then four topics opened, some review items and twenty or thirty Ask turns) costs about $0.15 + $4.16 + $0.30 + $0.60, about $5.20. At $4 the fourth topic is refused partway. A mock exam (about $1.28) is left for the second day, when the allowance is the usual $8.

The first-day figure is not what limits a wave of new accounts: the global reserve does. Accounts under seven days old are refused once the day's global spend reaches 75% of $40, so new accounts together spend at most $30 a day whatever each one's own allowance is. Cost if wrong: a few new accounts on one day reach that $30 a little sooner.

## A job's call waits for room held by calls in flight (2026-12-03)

Each model call reserves its worst case before it starts (`budget.reserve_call`), so a topic's jobs started together cannot all pass on the last cent. A reservation is far above what a call usually costs, so near the cap a job was often refused only because its siblings' reservations held the room, while the settled spend was under the cap. Only the four handlers that wait for the AI put that job back; every other content job failed with the allowance shown as spent, and a refusal in the middle of a handler lost the calls already made. Now the refusal is waited out where it happens, in the billing step before the call (`billing._begin`): a job's call asks again every 2 seconds, for at most 15 minutes, and goes on once the calls in flight have settled, or is refused as spent if they used the room up. Past the bound the job is put back to wait, or retried, as when the AI is busy. A call the student is waiting on is decided on the settled spend alone, as before.

A reservation is renewed every third of its ten-minute life while its call runs, because a call can outlast it: waiting for a model slot, the SDK's retries and a long stream all count. Before, a call older than ten minutes stopped counting and a sibling could start on the same room. If the process dies the renewals stop and the reservation lapses within ten minutes. Cost if wrong: a job near the cap waits up to 15 minutes holding its topic lock (shared, so its siblings still run).

## Every job that uses the AI waits for it (2026-12-03)

A job the AI cannot run (outage, rate limits, credit, the allowance used) goes back to waiting and is sent again once the AI is back or the allowance resets (`job_runner._defer`), instead of failing. Before, only grading and re-quoting waited. Every other job failed, and nothing started it again: a topic opened during an outage had its concepts job fail three times, the generation chain stopped because the AI read unavailable, and the topic stayed unprepared after the AI came back (WF11.retry-works failed on build A). The work was asked for (a topic opened, a file uploaded, answers submitted), and the routes already refuse new AI work while the AI is known to be down, so what waits is the work an outage catches in flight. A known outage, a provider that is down (no credit, no key) or a spent allowance waits at once. A rate limit or an overloaded model that an attempt runs into first gets the dispatcher's quick retries after Retry-After, because it is usually gone in seconds and the reaper only sends waiting jobs every minute; the job's last attempt waits instead of failing (`job_runner._waits_now`). The web app shows any waiting job as waiting for the AI, and the topic page clears a job's line when its content lands even if the poller had given up on it. Cost if wrong: a job over the allowance finishes after the reset instead of failing, so a topic's last pieces can be written the next day.

## Voice: "next" fetches the next question before the coach speaks (2026-12-03)

After a graded answer, a "next" (said, typed, or sent by the Next question button) runs `get_next_question` in oral quiz, or `next_claim` in guided reading, before the coach model is called, and the coach gets the result as the app's step. Moving on is one model call, and it no longer depends on the coach choosing the tool. Before the answer has its verdict, a "next" goes to the coach as before, because `get_next_question` would serve the same question. Teach-back is left to the coach: its next idea follows the explanation's grade, which the coach is already given. This replaces the "Left for the step that moves the coach's fixed turns into the app" line of the voice screen decision above for the move itself; the coach still words the question.

## The sample course (2026-12-03)

One finished course, made once by the real pipeline from openly licensed material, kept as a bundle and copied into an account on request. The copy runs no model call and makes no job. The calls made:

- **The bundle is a folder, `frontend/sample-course`, read by the web app.** `manifest.json` (version, id, credit, counts), `course.json` (units, files, chunks with their vectors, figures, topics, notes, quizzes, concepts, claims, edges) and `files/` (the uploaded files and figure images). It is in the repo because the copy must work on any deployment without a download, and the web image copies the folder in next to `prisma` (it always exists: its README says the format, the export command and the licence rule). The repo is public, so the material must allow redistribution with credit (CC BY or CC BY-SA, not NC or ND). With no bundle, or a broken one, nothing is offered and the broken one is logged.
- **A second request opens the copy the student has.** Alternative: add a second one. Rejected: it would fill the course list with the same course and spend a course of the quota. A deleted sample can be added again.
- **A route, not a server action** (`POST /api/sample-course`), so the existing mutation limit and course and storage quotas count it like any new course. The copy runs under one advisory lock per account, so two taps at once make one course.
- **A copy is told apart by `projects.sample_key`** (one per account, a partial unique index) and carries its credit in `projects.sample_credit`, shown on Home's offer, the course overview and the files list.
- **Ids are all new**, including the ones inside stored notes and quizzes. Files are written first under the account's own course folder, so every delete path and the watchdog sweep treat them as any upload; a failed copy removes them again.

## The image reader, measured through the app's own path (2026-12-03)

A2's check, run on the A1 corpus (20 pages) with the app's reader, prompt, models and Markdown step (`run_a1.py --arms app`; reports `evals/results/2026-12-03-a2b-app*.md`). On typed pages read by Haiku, over three runs: formulas exact on maths pages 94 to 100% (bar 70%), table cells 98% (bar 95%), no words invented and none dropped. Scans and handwriting read by Opus: no words dropped or invented, formulas exact 61% on printed scans and 56% on handwriting.

The check found three faults, each fixed where it starts:

- **A figure's printed caption was cut.** The image reader joined the caption with its own description and cut the line at 300 characters, so a long textbook caption lost its end. A caption is the file's text, so `clean_caption` no longer shortens one in any reader (the readers that find a caption by its look still take only a short paragraph as one). The image reader now writes its description in the `[Figure: ...]` line and the printed caption after it as a paragraph, so the reader's words and the file's words are not mixed in one line.
- **Superscripts on typed pages came out flat.** The reader copied "g/cm3" from the text layer, which has every raised or lowered character on the line. The typed-page prompt now says the layer is flat in that way and that the picture decides scripts. Run again, the cells read `\text{g/cm}^3`.
- **The scorer misread the app's form.** It counted an equation's printed number (`\qquad\text{(1.1)}`) as part of the formula, joined `\rightarrow\text{Na}` into one command, and skipped a stored figure's caption. With those fixed, maths pages that had scored 86% score 100% from the same reads. `--resume` now scores stored reads again with the current code, so a scorer or Markdown change costs no new reads.

**Scans stay on Opus.** Haiku through the same path dropped 11% of a printed scan's words and got 31% of handwritten formulas exact, against Opus's 0% and 56%; A1 found the same. Haiku costs about a fortieth as much, so the cost of a scan is settled by the per-account cap decided before `VISION_READ` is turned on, not by a weaker reader. Cost if wrong: scans cost more than they need to, which the cap bounds.

## Reading a scan and the allowance (2026-12-03)

Reading a page from its image is a model call made for the student, so it is billed to their allowance like every other call: one rule for money, and no exempt path a later call site could slip into. What changes is how much one file can take. A scan page is an Opus read of about $0.05 (measured: A1's batch usage, 1,000 to 1,500 tokens out, at live prices); a typed page read by Haiku is about $0.002. So `VISION_MAX_SCAN_PAGES` is 60: a file with more pages that have no text of their own is refused with a note to split it, and the largest scan one upload can bring is about $3, half of a first day. `VISION_MAX_PAGES` (120) still bounds the page images drawn per file, and a typed page over it keeps its text read.

The first-day figure stays at $6: four topics opened (about $4.16) and a 30-page scanned handout (about $1.50) fit in it. A student who uploads two long scans on their first day has the second read after the reset, page reads already paid for kept (`page_reader/cache.py`).

Alternatives. Not billing file reading to the student (as ingestion the app pays for): rejected, because it needs a second ledger rule and its own cap, and a student could then upload scans without limit inside the global cap. A daily share of the allowance kept for reading: rejected for now; the per-file cap gives the same bound with no new rule, and real uploads will show whether students bring more. Cost if wrong: a student with a long scanned reader splits it, and the later parts wait a day.

Page images are no longer all held in memory (review finding 8). `sandbox.open_document` keeps the parse's work folder for the length of the chunk job's read, and the reader loads each page image when its call starts, so only the pages in flight (`VISION_CONCURRENCY`) are in memory.

## Pages are read from their images, with no setting to turn it off (2026-12-03)

`VISION_READ` shipped off until two things were settled: what a scan costs the student (above) and that a file's page images are not all held in memory at once (finding 8). Both are settled and A2's check met its bar through the app's own path, so the setting and its off path are deleted rather than left as a switch. A scan is accepted up to 60 pages of pictures and read by Opus; a typed page with maths or a table is read by Haiku (a figure is read on its own by the figure reader) and checked against its text layer; other pages keep their text read. The upload hint, the FAQ and the privacy page say that scans are read from their images, and a file with nothing readable says so without telling the student to find a copy with selectable text.

A switch was not kept because an off path nobody runs stops working without anyone noticing, and the workflow suite can record only one of the two. Cost if wrong: a fault in the image reader needs a code change to route around, not a setting; a failed page read already falls back to the page's text layer, so a fault costs quality on those pages, not the upload.

A1's timing accept (quiz ready in about half of PERF-BASELINE's 393 s from concepts queued to quiz done) is measured from the real-course walk's job rows on production, not from a timed run on the mock model, whose made-up model times would mostly measure themselves.

## Running headers and footers are cut from a PDF page's text (2026-12-03)

The first try at the sample course (Biology 2e, 7.1 to 7.4) showed every PDF page's text carrying its running lines: "196 7 • Cellular Respiration", "7.1 • Energy in Living Systems 189", "Access for free at openstax.org". Once pages are joined into chunks they sat in the middle of paragraphs, so they reached concept quotes, retrieval and every generated item, and a page read from its image (which leaves them out) disagreed with a page read from its text. The cause is that the PDF path took the whole page, so the fix is one clip per page, found once per document (`pdf_running_text.RunningText`) and used by every read of that page: the Markdown read, the text layer, the validation read, the routing facts and the figure reader.

A line is cut when it lies wholly in the top or bottom 12% of the page, stands apart from the body by at least its own height, and is a page number, repeats (digits ignored) at the same height on a quarter of the pages, or begins or ends with a number that fits the document's page numbering. A repeated line much larger than the body text (a slide title) and a caption are kept. A 1- or 2-page file loses only bare page numbers. Measured on the corpus: 120 words cut from the 15-page sample, 190 to 296 from longer OpenStax chapters, 12 to 65 from the workflow files, all running text (a quiz's empty "Name" line counts as running text).

Alternatives. Telling the concept and notes prompts to ignore running text: rejected, because the lines are already in the chunk and in retrieval by then, and every consumer would need the rule. Dropping repeated lines after the text is read: rejected, because the text has lost where on the page a line was, and a repeated line in the body (a refrain, a code line) would go. Cost if wrong: a short heading that sits alone in the top strip with a number that matches the page numbering is cut; it stays in the page image read when the page has maths or a table.

## The upload estimate is per file, from the pages it reads from images (2026-12-03)

With pages read from their images, a file's time is mostly its image reads (seconds each) rather than its size, so one median time shown for every file was wrong both ways (the workflow recording's quiz waited 22 s with no estimate). The check now counts the pages the chunk job will read from images and stores it on the material (`metadata.imagePages`, beside `pageCount`), and the web app fits a fixed time plus seconds per such page to recently finished files (Theil-Sen, at least 5 files). A file shows "usually about ..." for its own count once it is checked, nothing before (an upload still being sent or checked has no count), and "... left" at its own pace while its pages are read from images. The workflow harness counts that time left as an estimate, timed from when it was shown.

Alternatives. Fitting on file size: rejected, because a 2 MB scan and a 2 MB typed chapter differ by minutes. Counting pages before the check, in the browser: rejected, because which pages need an image read is decided by the parser in the AI service. Cost if wrong: a typed file with few image pages but a slow concept step shows a short figure and then "taking longer than usual".

## File lists show the newest file first, and a batch starts after the highest position (2026-12-03)

Finding 4 was a list in no order at all (8, 7, 6, 4, 5, 3, 2, 1). Since A2 every list of a course's files in the web app is the exact reverse of the file order the course reads them in (`FILE_ORDER_NEWEST_FIRST`), both while a batch uploads and after a reload, so a file just added appears at the top beside the place it was dropped. The workflow check had been written for oldest first and was left failing; it now checks newest first on the setup page and on Materials.

The same look found the fault under it: a new batch was numbered from the number of files the course had, so after a file was deleted a new batch took positions older files still held and the list mixed them in. A batch now starts one past the highest position the course has or is sending. Cost if wrong: none found; a file uploaded before positions were stored has position 0 and sorts last, as before.

## A job held for the AI says what it waits for (2026-12-03)

The AI service holds a job at the stage `waiting_for_ai` both while AI is down and while the student's daily allowance is used, and every surface worded the stage as an outage: "Waiting for AI to be available". The workflow recording with the image reader on found it on a scan uploaded past the limit. The file's reading waited for the reset, as it should, but its row said "Waiting for AI to be available" with a running clock and "taking longer than usual". The AI status already knows which reason applies, so one function (`waitedFor`, read through `useWaitedFor`) words the wait for every surface: the file row, the job status line, the quiz and exam grading panels and the regrade banner. Past the limit they say "your AI allowance resets at 4:00 PM" in the student's time, and during an outage "AI is available again". A waiting job shows no elapsed time and no estimate. WF9 now checks the scan's row.

Alternatives. Reading a scan past the limit anyway, as a file's check is: rejected, because a 60-page scan costs about $3, which is not a small fixed cost. A separate stage from the AI service for the allowance: not needed, because the status the page already polls says the same thing. Cost if wrong: a stale status (it is polled every minute) words an allowance wait as an outage for up to a minute.

## The upload estimate counts working time only, and one mix-up is one focus card across the course (2026-12-03)

The independent review of the batch-1 branch found that the estimate counted time no work was done. The fitted times ran from a job's creation, so a file's queue wait, a retry's failed attempt and its back-off all counted as reading. The "... left" pace divided the time since upload by the pages read, so the check, the queue and a hold for the AI all counted too: after an overnight hold a 40-page scan would have shown hours left. A file read twice could also give the fit its older run. Now a job's time runs from its first claim (`startedAt`) to its end, only jobs that finished on their first attempt count, and each file gives its newest run. The pace while pages are read comes from the pages seen read while the student watches, from the first count seen to the latest change, and starts again after a hold. Until a page has been seen read, the pages left use the fitted seconds per image page. A hold gives its attempt back and leaves no mark on a finished job, so a held job can still be a sample. Holds are rare, and the median fit keeps one long file from bending it. Cost if wrong: a course of held files makes the "usually" figure long until newer files replace them (45-day window).

The same review asked whether merging mix-ups across topics (one card per mix-up's words in This week's focus, since the WF3 recording) hides a second topic's card. That is by design. The same words on two cards are the repetition the change removed. The other idea is not dropped: it still comes in for any other reason it has, and its mix-up shows on its own topic page. Cost if wrong: a student whose same mix-up spans two topics sees it once, under the first topic in course order.

## Confirm confirms the list on screen, and a file with nothing to plan from plans nothing (2026-12-03)

The production walk (W4) found the topic list replaced while the review page was open. The past exam, uploaded last, started a second course plan from the same lectures (an exam is never planned from), and its plan replaced the topics on screen; Confirm then confirmed a list the student had not seen. Two causes, fixed at each. Every finished file started a plan whatever it added, so a plan now records the chunks it was made from (`inputs`, a hash of the planned files' chunk ids) and a file whose arrival leaves that hash unchanged starts none. And Confirm trusted whatever was stored, so the page now sends the ids it shows, and Confirm refuses (409, then the page reloads the list) when a plan is running or a waiting topic is not among them. It takes the planner's lock, so it cannot land inside a plan being stored.

Known limit, kept: a topic the student renames before Confirm is still unconfirmed, so a later plan of new material can replace it and the rename is lost. Marking a rename as confirmed would fix that but would switch the planner to its incremental mode for a list the student has not confirmed. The 409 now stops that plan's list from being confirmed unseen, so the cost is a retyped name. Cost if wrong: a student who renames topics and then uploads more lectures before confirming loses the names.

## Voice: fixes from the production walk (2026-12-03)

**Notation is sayable, working is not.** `hasMath` (`lib/voice/concept.ts`) takes the typeset spans out (`MATH_SPAN`, the one `speakable.ts` already speaks) before it looks for working, so "$f(n) = 3n^2$" and "$\Theta(n^2)$" are questions the coach can ask and the board shows rendered. A numerical question, a plain-text equation or sum, and a request to calculate, compute, solve or derive still cannot. The AI service's own filter for generated questions (`routes/voice.py`) strips the same spans first. The quiz writer typesets every symbol, and until this change all ten questions of one quiz were dropped and Quiz me could not start. Cost if wrong: a question whose notation is too long to say reaches the student; the board shows it as written either way.

**Writing questions at Start is a long wait, not a request that can time out.** Ten questions are about 4,300 output tokens. Start waited 20 s, the model finished after the web service gave up, and the paid set was thrown away. Decided: the wait is `DRILL_WAIT_MS` (150 s, `drill-pack.ts`), sized to the real time with a busy lane on top; a quick round writes its topics side by side instead of one after another; the lobby says "Writing your questions from your notes" while Start waits and, before Start, that Start will do it. Nothing is lost if the wait is still exceeded: the AI service already keeps a topic's finished set (`voice_drill_sets`, keyed by the notes, count, difficulty, concepts and prompt) and finishes it when the web service has disconnected, so the next Start gets it back without a model call. Alternative not taken: write the set in a background job when the quiz is made. It costs a model call for topics nobody opens in voice, and the cache already covers the second Start.

**The status says what Start can do.** `voiceQuizStatus` has three answers: `ready` (a quiz question the coach can ask aloud exists), `writes` (none does, the topic has notes, Start writes the questions) and `missing`. Before, a topic with notes was "ready" whatever its quiz held. `voiceQuestionSupply` is the one count the lobby status and the project health route (`voice.ready`, `conceptualQuestionCount`) both read; the health route used to look only at the quiz stored with the topic, not every standard set.

**The typed lobby hides what typing does not use.** With "Type answers instead" (or a browser that cannot listen), the speech notice, the better-recognition box, the microphone line and "out loud" in the heading are not shown; the language, focus and spoken-replies options stay, because the coach can still speak.

**A filler line is audio only.** "One moment." exists to cover a silence that only audio has (spec 19.3). It is spoken when replies are spoken and is never written into the transcript, and with speech off (typed practice, or replies muted) it is not said at all.

**Teach-back records what the student's own words covered.** `ConceptState.covered` holds the claims the latest assessment marked covered (it grades everything said about the idea, so it replaces the one before); `gaps[...].explained` stays "the coach explained it". After each assessment the browser is told the covered claims, how many are open and where, and the summary lists what was explained in the student's own words even when the idea never closed, and what is still open. `ConceptState.probed` keeps the claim probed last turn.

**A right answer to the last probe is confirmed first.** When the claim probed last turn is covered and the turn moves on to another claim, the assembled reply opens with "Yes, that part is right." (or one other fixed line) in place of "You have part of it."; before an explanation it goes in front. It is never said for a claim the grader did not mark covered, nor while the same claim is still being asked about. The Python mirror and the parity fixtures follow (`confirmedProbe` and `confirmed_probe`).

**Answers after the probes are not scored as new retrievals, by design.** The first explanation of an idea is graded and stored as a recall attempt with its evidence; the answers that follow the coach's probes are assessed together with it to steer the next move, and are not stored again, because they follow the coach's questions (the same rule as a second answer in the oral quiz, `tools.ts`). The one later answer that counts is the say-back, as level 2. This was written only in code comments (`teach-tools.ts`, `assessExplanation`); it is here now. Open: the covered claims of the last assessment are not written as assisted evidence, so a student who covers two of three claims after probes has only the first answer's evidence plus the say-back and the new example.

## Production walk 2026-12-03: content faults, fixed at the instruction or the one shared step (2026-12-03)

Five faults of the walk (W6, W8, W10, W11, W16 point 2) had a cause each in what a prompt asked for or in one step all content passes through. None is a special case in code.

- **Claims are general statements, never a step of an example (W16).** The concept prompt now says a claim is a definition, rule, property or reason that holds beyond one case; a worked example may be the quote behind a claim but is not one, and it says why (the student finishes an idea by stating every claim). A counter-example sits beside the positive one. Cost if wrong: a procedure that is itself the idea (a "procedure" concept) has to be stated in general terms ("each student's birthday is checked against the record kept so far"), which is a harder claim to write and to grade. The extraction eval scores only the quotes (A1), so no case in it changes; concepts already stored keep their claims until they are re-extracted.
- **A partial recall verdict says what is missing (W10).** `ClaimVerdict.missing_part` is written by the grader only for a partial claim, before the pointer, and the pointer then asks only about it. The grader is told to judge meaning not wording ("works for inputs of any size" covers "defined over arbitrarily large inputs"), and to use partial only when it can name what is left out, otherwise the claim is covered. If a partial verdict names nothing, its pointer is the plain "Look again at p. N: <concept>" fallback instead of a question that may ask for the whole claim. The recall view and the voice teach-back read the same `pointer` and `probe`, so they needed no change. Alternative: have the frontend hide the pointer when it overlaps the student's quote. Rejected: it would patch one screen and leave voice asking the same question. Cost if wrong: a slightly more lenient grade on a paraphrase; the A5 recall gates (wrongly passed above 6%) are the check, and have not been re-run.
- **`feedback_incorrect` is a nudge; `explanation` is the worked answer (W11).** The step writer was given one sentence ("an explanation, feedback for a correct answer, and guidance for a wrong one") and wrote the worked answer into the wrong-answer field, so a first miss showed the answer beside "Try again" and the hint ladder. The three fields now each have a job in both the instruction and the schema descriptions: `explanation` may state the answer and the working, `feedback_correct` is one sentence of confirmation, `feedback_incorrect` names what to check without a result. The practice step shows the nudge on a miss and never the explanation; on a right answer it shows the confirmation and puts the explanation behind "See the worked explanation", and "Show answer" still shows it. Steps already stored keep the old text until their practice is regenerated, and on a right answer the folded explanation hides their repetition. No code check on the nudge: an answer-giving nudge would have to be told apart from a legitimate restatement of the question's numbers, which is the leak judge's job, and hints already pass it.
- **Sources of an item come from the support check when the generator names none (W6).** One real call (Opus, the production model, 5 questions from a three-excerpt topic) listed an excerpt for all 5, so the model leaving `source_excerpts` empty could not be reproduced and the warm-up's prompt, schema, refill and storage are the quiz's. What the code does differ on is that nothing requires a citation: the support check treats an item that lists no excerpt as "check against all", keeps it, and the empty list becomes `sources: []`. The check has already read the excerpts and quoted, verified, the passages that support each kept item, so an item with no listed excerpt now takes those as its sources. That covers every set that passes the check (warm-up, quiz, exam, review items, gap check), not only the warm-up. The shared rule line also gives the reason the student needs the list. Cost if wrong: a source can name the passage that supports the key rather than the one the question was written from, which for a student looking something up is the better place anyway.
- **Page text lists are normalised once, where pages become chunks (W8).** The image reader does ask for `list_item` blocks with the marker as printed and a level, and text-layer PDFs go through pymupdf4llm, which already writes "•" and a leading "–" as "-" with nesting (checked on a built PDF). What failed was in between: the reader's markdown wrote the printed marker ("•", "–") in front of the item, which markdown does not read as a list, and every reader leaves blank lines between items, which render as paragraph gaps. `tidy_lists` runs on each page's text before sectioning, so all readers (PDF text layer, image reader, Word, slides) get glyph bullets as "-" and tight lists, leaving code and display maths alone; the image reader's markdown also maps its markers (numbers kept, bullets to "-", letter markers kept as text) and nests four spaces a level, never deeper than one under the item before. An en dash is a bullet only inside a list run and an em dash never is, because both open sentences. Chunks already stored keep their old text until the file is re-read.

## Display faults from the production walk (2026-12-03)

Eight faults from the walk of studymargins.com, each fixed where it starts and then swept for the places that show the same kind of thing.

**Maths in answers (W7).** An option or answer written by a model is shown through `MathText` wherever it appears: warm-up results, recall (what your pages say, the pointer questions), the Ask and reader check cards, the reader's tutor replies, the mix-up on the map panel and in the progress focus. The quiz review, practice and the mock exam review already did. What the student typed is not read as markdown: `TypedText` typesets only its maths spans and leaves everything else as typed, and the sent Ask message uses it. "Explain this mistake" now fills the box with plain characters (`mathToPlain`: "Θ(n^2 log n)", "n/2", "√(n)"), because the box is something the student reads and edits, and a LaTeX string in it is neither. The tutor still gets the formula in words a model reads easily. Cost if wrong: an unusual command prints as its bare name, never as a backslash.

**A miss's sentence and place (W13).** "About your pick" stitched the misconception into "if you think ..." so its capital landed mid-sentence. Model text that is a sentence now follows a colon as a sentence of its own ("That answer fits a common mix-up: ..."). The sweep of other templates found only colon joins, which are fine. A missed question's card ends with "From lecture-1.pdf, p. 2", so a "Where to look" pointer to a place that line already covers is left out (`pointersNotShown`), in the quiz results and in review sessions, which had a narrower ad hoc rule for the same thing. A pointer to another place, or with no page, stays. Cost if wrong: a pointer to the same page number of a different file is hidden; pointers carry no file id.

**Wide tables (W9).** The base style lets every cell and link break anywhere, so a long pasted address cannot widen the page. In a table that also let the table shrink to the column and cut "input" and "1,000,000" in two, and the scroll box never had anything to scroll. Cells in rendered Markdown now break between words only (`markdown.css`); a table wider than the column scrolls inside its own box. Every Markdown table (reader, notes, Ask, exams, reviews) goes through one renderer and one stylesheet.

**Slides (W3).** A deck is read one slide per page, so its places are slides. One rule, `placeUnit` and `formatPages` in `lib/topics/sources.ts`, words a place for the topic list, Ask citations and their dialog, notes sources, reader dividers, "Where to look" pointers after a miss (practice, recall, quiz, review, map), the next-activity reason, voice "look again" links and the recall grader's pointer (the AI service gets `page_unit: "slide"`). Where the link opens: a deck is a download and has no address for a slide, so a deck's link opens the file from its first slide, as for any non-PDF; the place is in the words, and Ask's citation card offers "View excerpt" for a deck as before. The prompts that put "p. N" into model context were left as they are; the model sees a page number there.

**One figure for topic progress (W12).** The topic header says "Topic progress" and rounds down (`masteryPercent`, so 79.6 never reads as the next band). The quiz result said "Mastery" and rounded to nearest, so 55.6 read 56 beside the header's 55; the plan's review rows did the same. All three now use `masteryPercent` and the glossary's words. The other gap (header 10%, "from 16%") was a stale header: the header reads the server and practice did not refresh it until a whole problem was done, while each solved step moves progress. Practice now refreshes it when the solved count changes. Not covered: evidence from reader checks, which also does not refresh the header; the quiz result is correct then, and the header catches up at the next refresh. Cost if wrong: one extra soft refresh per solved step.

**Warm-up address (W5).** A topic being prepared opens on `?view=warmup&entry=1`, not `?view=read&entry=1`: the path highlights the view in the address, and the panel says the warm-up is being written. The page already showed the same panel at that address.

**File row status (W1, W2).** The status column was a fixed 13rem. The count and the step ("3 of 40, step 2 of 3") now follow the phase word as a part that does not shrink, so a narrow column cuts the phase word and never the figures; the time line is one line cut at its end, never wrapped; the column is 16rem from the medium breakpoint and 22rem from the large one. A phone's status already has the row's full width.

## Ask explains a graded mistake with its answer in hand (W17, 2026-12-03)

The walk's "Explain this mistake" link opened Ask with the question and the student's answer in the box and nothing else. The router filed the message as `check_answer`, which is told not to state the correct value, and every reply waited for the leak judge (about 15 s); the first reply was flagged and written again (`event=tutor_leak scope=ask intent=check_answer`), a second Opus call and 8 more seconds, to hide an answer the review page had just shown. Explaining a mistake needs the right answer.

- **The link carries a reference, never facts.** `item=quiz.<attempt id>.<question index>` or `item=exam.<submission id>.<question index>` (`lib/ask/reviewed-item.ts`), added by `explainMistakeHref` from the quiz review (results, past attempts, a quiz graded after waiting) and the mock exam results. The review lists of review sessions, warm-up results and the partial quiz view offer no Ask link, so they have nothing to carry; a partial quiz has no saved attempt yet and its link stays a plain Ask turn.
- **The server decides it is graded.** The Ask page passes the reference to the first send of a new conversation only (like the concept). The chat route reads the question, the student's answer, the right answer and the explanation from the database (`lib/ask/reviewed-item-server.ts`): a quiz attempt of this student and course (an attempt exists only once graded), or a submitted and graded exam attempt of this student and course, and a question not answered fully right. Anything else (another student's attempt, an exam in progress or waiting to be graded, a made-up id, a right answer) drops the reference without a word and the turn is an ordinary Ask turn. The facts go to the AI service as `reviewed_item`; the browser is never the source of the answer or of "graded".
- **The thread remembers the reference, not the facts.** `ChatThread.reviewedItem` holds `{kind, attemptId, index}` (migration `20261217000000_chat_thread_reviewed_item`). Every later turn of the thread loads the facts again, so a deleted attempt or a changed grade stops applying, and a reload or the thread list needs nothing from the URL. What the student sent is what is stored and shown; the facts ride only in the request to the AI service and in the last user message, never as a stored message.
- **A turn is about the item when the router says so, each turn.** With an item, the router call gets the question (`<reviewed_question>`) and one more paragraph, and sets `about_reviewed_question`. A message about it (explain, why was mine wrong, why is the right one right, how do I remember it, a follow-up) becomes an `understand` turn in the new mode `review`, with `reviewed_item: true` on the route. A new problem in the same thread, even on the same topic or with new numbers, is false and gets the normal routing and leak judging; a router that fails leaves the degraded, judged lookup as always. Alternative not taken: the reference applies to the turn it was sent with and to every follow-up until the student asks something else. That needs a rule for "something else", which is the router's job; and a student who edits the draft into a homework problem would have had it answered unjudged. Cost: the router sees the item's question on every turn of such a thread (no extra call), and a follow-up the router reads as new is answered the old careful way, a little slower. Limit: this is a tutoring boundary, not a security one; a student with a graded miss could word a different problem so the router calls it about the item. The review prompt tells the model not to work another problem.
- **What the AI service does differently.** `is_judged` is false for a reviewed turn (it also skips the homework-like string check, which a pasted question with options tripped). The reply streams like an understand reply. The situation block carries `<graded_item>` (question, the student's answer or "(left blank)", the right answer, the explanation shown with it, each clipped) and `Mode: review.`. The frozen system prompt gained the mode's paragraph, two clauses (the graded item is also something to answer from; mode review is the exception to "do not hand it over") and stays one byte-identical string for every turn; per-turn facts are in the last user message. The mode paragraph says why (the student has seen the answer; the aim is that they understand why theirs was wrong and remember the right idea), asks for what their answer got wrong, why the right one is right in about 120 words with citations, one way to remember it, and no check question.
- **Bookkeeping.** A reviewed turn does not move the thread's count of understand turns with no attempt and records no level-3 evidence (`nextUnderstand`, `replyTaught`): the quiz or exam already recorded the miss, and a later new question in the thread should start as if the explanation had not happened.
- **Not measured.** No model call was made for this change. The router's `about_reviewed_question` decisions and the review reply's quality are untested against the live models; the mock provider only checks the wiring. Run the Ask eval with a graded-item set before relying on the router's call.

## Flow faults from the student walk (2026-12-28)

A walk of the whole journey on the redesigned app, at 1440 by 900 and 390 by 844, with the mock AI. Each fault is fixed where it starts and then swept for the places that work the same way.

**The result of a check is always on screen.** On a phone the verdict of a practice check came up under the fixed bar with the main button: the screen did not change, so a student could not tell that the check had landed. The keyboard went to the button in the bar, which is always in view, so nothing scrolled. One helper now decides this for every surface (`bringIntoView` in `lib/hooks/use-focus.ts`): the page scrolls only as far as it takes to show the result, and a result taller than the screen is shown from its first line. The page itself says how much of the screen its bars cover (`scroll-padding` in `globals.css`, for the app bar, the topic's path or attempt bar, and the bottom bar of an attempt), so no screen carries an offset of its own. Practice, recall, warm-up, quiz and review results, the Ask card, the map panel and a failed exam all use it.

**After Next, the student is at the next thing.** "Next step", "Finish", "Next problem" and "Start over" in practice took away the button that had the keyboard and left it at the top of the document. Focus now goes to the new step, the closing line or the problem's title, and brings the whole block into view.

**A reading keeps its place.** A topic's reading is about 16 phone screens long, the plan splits it over two days and says "Pick up where you stopped", and it opened at the top every time. Where the student stopped is now kept with their other unfinished work (draft surface `reader`, one per topic), and the reader offers "You stopped at p. 6 of notes.pdf" with "Go on from there". It offers and does not jump: a page that opens in the middle hides the questions to read for, and a screen reader would start in the middle of a text.

- The place is the last passage the student settled on for two seconds, not the furthest one. Someone who looks ahead and then goes back to read is offered the part they were reading.
- Where a link lands ("Read to answer", an address that names a passage) is not a place. Reading on from there is.
- The place belongs to one version of the reading. When the notes are written again the offer goes, even if a passage keeps its id.
- It goes when "I've read it" has been saved, not when the button is pressed, so a save that fails loses nothing. Like every draft it lasts 14 days after the last write.

**A late result moves only a student who is still there.** The reply in Ask, the check card after it and the grade of an answer take seconds to arrive. They scroll or take the keyboard only for the action the student just took, and not if the student has scrolled, typed or tapped since (`studentStays` in `lib/hooks/use-focus.ts`). An old conversation opens at its end, which stays in view while the replies are still being drawn, and not at an unanswered card further up.

**A conversation follows its end until the student scrolls up.** Only a move up stops it, whether by wheel, touch, keys or the scroll bar. The distance to the end does not: a reply that grew by more than a few lines between a scroll and the news of that scroll looked the same as a student who had gone back to read, and the view stayed part way up. Small moves add up, so a slow drag of a pixel at a time stops it too. Scrolling down to near the end, asking something, and Try again each start the following again.

**One announcement for each change.** Where the keyboard moves to a new heading or result, a screen reader reads it because of that move. Such text is no longer a live region as well, because it was read twice ("Problem complete", the saved grade).

**Review with nothing due has a way on.** It said "Nothing is due" with everything else folded away. It now ends with the same "Next today" row as every finished task.

**"Review" means spaced review only.** During setup the button to the topic list said "Review topics", and a confirmed course said "3 new topics to review", next to a Review page that is something else. Both now say "check": "Check topics", "3 new topics to check". The step was already called "Check the topics".

**The server replaces a file, once it has read the new one.** The page used to upload the new file and then delete the old one itself, before the new one was checked. A damaged replacement left the student with no usable copy, and a failed delete left both under a message that said "Replaced". The new file now records which files it replaces (`Material.replacesIds`). The job that makes it ready deletes those in the same transaction. If the file is refused, cannot be read or is removed, the earlier copies stay, and the new row says "Your earlier copy is kept."

- Every way to replace goes through this: Replace in the "already here" question, "Replace this file instead" and "Replace with another file".
- Replacing a copy that is itself still waiting to replace another hands on what that one was to replace, so no old copy is left behind.
- The page does not remove a row on its own. It says what the course's list says: "Replacing a.pdf. The earlier copy goes once the new one is read.", then "Replaced", or a warning that names the file that could not be read. With several files there is one line that covers each of them, and no toast that repeats it.
- The page knows that an earlier copy is gone from the replacement it started itself. A second tab that kept an upload row of its own for that copy, and never saw it in the course's list, shows the row until it is loaded again: the Materials page does not read its list again when the tab gets the focus. Accepted.
- A file chosen twice in one go is uploaded once, and the page says so.
- `replacesIds` lists what is still to be replaced. It is emptied in the transaction that deletes the copies, so the AI service's look for unfinished replacements, once a minute, reads the few files that are waiting and not every file that ever replaced one. A partial index holds just those. That look waits, without an error, until the database has the column: the AI service can start before the web app's deploy has added it.
- A plan that an older instance makes while a deploy is under way can be built from both copies. The new instance then removes the earlier copy and does not plan again, because a plan costs money. The course is left as it is when a student deletes a file after its plan was made. Accepted.

**One order for locks on a course's rows.** A write that touches several kinds of row in a course locks them in this order, in both services: job rows, files, topics, units, and last the course or the account. Within a kind it goes by id, and a write takes only the kinds it needs.

- Why it matters: a plan wrote its topics in plan order while a past exam's map took them in id order. If the two met, Postgres could end the plan, and the job would run again and pay for the same model calls twice.
- Job rows come first because a job that finishes marks its own row as done and then removes the files it replaces, in one transaction. The deletes in the web app follow that order, so the job runner did not have to change.
- The course row comes last because of a trigger in the database, `materials_touch_project_files_changed_at`: it writes that row whenever a file is added, deleted or given another status, so any change to a file ends by taking the course.
- The plan, the exam map, the ideas of a topic with their quotes and links, a replaced file, and the web app's merge, move, confirm and delete of a topic or file keep to it. So do deleting a unit, a course or an account, and putting units in a new order. The web app's shared locks are in `lib/topics/lock-topics.ts`.
- A write that follows paid calls is tried up to three times on its own, with the result it already has. Deleting a course or an account is tried again too, because the clean-up of stuck jobs updates many job rows in one statement and does not lock them by id. When Postgres ends that clean-up instead, it is logged and not reported to the operator: the next run, a minute later, does the work. Merging or deleting a topic and deleting a file are tried again as well, because they also touch notes, ideas and drafts, which this order does not cover.
- A write that only reads the files it cites takes a share lock on them (`FOR SHARE`). The weaker `FOR KEY SHARE` is not enough: a course delete does not wait for it when it locks the files, and then does when it deletes them, with the topics already in its hands.
- What a student deletes while a paid model call is under way costs only what pointed at it. Ideas are stored without the quotes from a deleted file, links to a deleted topic's ideas are left out, a plan makes a deleted unit again under its old name and in its old place, and an exam is graded when one of its topics is gone. Before, storing the result failed and the job paid for the call again, or lost it.
- Deleting a unit looks for topics again once it holds the locks. If a plan has just put one in it, the student is told and the unit stays.

**The web app's own paid results follow the same rule.** Recall, the reader, quizzes, reviews, the warm-up and voice answers read the topic, its ideas and the file before the call and store the result after it. A merge, a delete or a new extraction in between made the storing fail, and the student got an error for an answer that was graded.

- Evidence is decided in one place, `recordEvidence`. Under its locks it leaves out ideas that are gone and files every event under the topic its idea is in now. It takes the topic rows (`FOR SHARE`) before the locks on a student's ideas, so a write that waits for a merge holds nothing another write needs.
- The result itself goes where the topic's work went (`lib/topics/held-topic.ts`): the same topic, or the one it was merged into. A merge keeps no record of its target, but it moves the ideas and the quiz sets, so where those are now is the answer. A quiz that waited for its grading is applied on the topic its own row names, held first, so a merge at that moment cannot delete the attempt.
- When the topic was deleted, a reader note, a voice answer and a review answer are kept without it. A recall answer and a quiz attempt are not, because the page that would show them is gone. When only the file was deleted, the note keeps its quote.
- Practice stores its progress and its evidence on two connections, so it takes the topics of the course first. Otherwise it and a merge could wait for each other in a way Postgres does not see.
- A merge also rewrites the topic on each question inside stored review, warm-up and voice sessions. Before, a review question of a merged topic could never be answered. Migration `20261228190000_merged_topic_ids` does this for sessions stored earlier. Questions of a deleted topic stay as they are.
- Exams keep the ids they were made with. An exam graded after a merge still counts for the course and not for the topic, because a merge records no target. The ideas its questions name would show where the topic went; that is not used yet.
- New topics that join a unit are placed after its last topic, also when there are several. When the student has emptied the unit, they go after the topics of the units before it.

**Smaller ones.** An empty "Worth another try" is left out where it stands above other work (it stays in the margin of a wide screen). A single empty day on a rolling plan says "Nothing planned yet." and leaves the exam date to the row and the button that open it. The quiz's bottom bar stays one row on the last question. The topic hint on a new mock exam has the full width of a phone.

**Kept as it was.** "Try again" in practice empties the box. Keeping the missed answer was considered, and it makes a second Enter send the same wrong answer as a second miss.

## Practice tries the idea that went badly again; the design checked against a published Socratic tutor (2026-12-28)

The tutoring design was read against Jane Street's open `socratic-tutor` agent skill (github.com/janestreet/agent_skills, MIT), a prompt for one long chat: a diagnostic, a skill map at levels 0 to 5, one question at a time, strict levels, spaced review and a final assessment.

**Where Margins already does it.**
- A diagnostic before teaching: the topic warm-up, where a right answer marked Guessing counts as wrong (`warmup-bracket.ts`); the support band sets how much of the first example is worked (`fade.ts`).
- A skill map: the concept is the unit (D2), labelled not started, shaky, getting there, solid or fading (`concept-mastery.ts`), shown on the map (D15). Words a student reads, in place of 0 to 5.
- One question at a time, ending on it: the practice tutor's last sentence is one question or one instruction, and the app cuts a second question (`limit_reply`).
- When wrong, a narrower question instead of the answer: the hint ladder climbs one rung per real attempt (`lib/tutor/state.ts`), and an answer from a wrong idea gets a counterexample (`confront`).
- Explain, then test again from another angle: after help, `confirm` asks a transfer question with new numbers, and a review session closes with fresh-form retests of its misses (`review-select.ts`). Practice between problems did not; changed below.
- Levels earned on independent checks, one of them unprompted: the evidence cap (one rating 0.5, two 0.8, a whole quiz counts once), and solid needs a success on a later day on an item not seen before (`delayedNewSuccess`). Help after the first try changes only flags (D19); instruction has weight 0 (D20).
- Spaced, interleaved review that can lower a level: FSRS per concept (D5), interleaved items, and fading when retrievability drops.
- The top level needs an explanation: a judgment concept stays below solid until a recall answer explains it well (`explainedWell`); voice has the teach-back.
- No flattery: plain verdicts, praise for the move and not the person, never warmer or colder.
- A final mixed assessment: the mock exam. Save and resume: everything is on the server (D3, D22), so there is nothing to paste.
- Not quizzing someone who asked a one-off question: Ask answers questions; the tutoring loop lives in practice, review and voice.

**Where Margins goes further.** Levels come from a replay of the evidence and a scheduler, not from the model's impression in a chat. The app picks the move and the rung and the model writes only the words (D12), with a leak judge on each sentence. The material is the student's own files, with page pointers (`to_source`). Practice, quizzes and review work with the AI down (D13). Difficulty and the fading of worked examples follow the evidence without the student having to ask.

**Changed: after a struggle, the next practice problem practises the same idea.** A struggle is a step at Connect or deeper, an "I don't know", a shown answer or the worked example. The next problem used to be the first easier one, whatever it practised. Now, looking forward from the problem just finished and wrapping, it is the first open problem with a step on a concept of the steps that went badly (a step without concepts of its own carries the problem's, and a step already done does not count): an easier one first; else one at the same difficulty, with a worked example as the first thing offered. That same-level retest is given once per concept: a concept that also went badly on another finished problem of the same difficulty has had it. The limit is per concept: a problem on that concept and a second one that went badly is still a retest of the second. With no such problem, the easier problem as before, else another idea at the same level with support first. When only harder problems or used-up retests are open, no problem is recommended: the panel says so, offers the support, and "Choose a problem" (and the way back from the support) opens the list of problems. An "I don't know" is read back from the server's own record (`tutor_state`), so another device or a reload chooses the same way. The panel says "The next problem tries the same idea again" (with "at an easier level" when it is), "an easier one" only when the next problem is easier, and whenever support is recommended first it is the primary button and the sentence says so: "See one worked through first", or "Read that part again first" when no written example covers the concept and the reader shows a passage on it. With neither, and no examples written (or none that can be read), it says "Have an example written first", because that page writes them; with examples written on other ideas only, no support is offered (`practice-next.ts`, `practice-state.ts`, `practice-view.tsx`). Every link from practice into the examples, the pages or the explainer carries the problem (or the quiz) to go on to, and their next button leads there; practice opens that problem if the title at that position is still the same and it is not finished (`onward.ts`). Alternative: always the easier problem. Rejected: an easier problem on another idea does not test again what failed, and every step already carries its concepts. Cost if wrong: a student who struggled may get one same-level problem on the same idea, with the example offered first, where before they got an easier one on another idea.

**Changed: the worked examples open on the concept they were opened for.** Every link into the examples with `?focus=` (after a practice problem, the next activity's "hard twice" step, the easier step after a miss) used to open the first example, and every full example the student opened recorded the focus concept as shown, whatever it was about. Now the view opens and scrolls to the first example with a step on that concept, and an example records the instruction event only when it has such steps and all of them can be read, each "why" the student was asked to guess included, not when it opens (`examples-view.tsx`). An example that does not work with the concept records nothing. So nothing sends a student to examples that do not cover the concept: the "hard twice" step (`next-activity.ts`, rule 7) and the easier step after a miss (`instruction-server.ts`) check it first. When examples are written and none covers the concept, the "hard twice" step opens its pages instead, once after each fail, and then the later rules go on, so it cannot repeat without a new fail. When no examples are written yet it still opens them, with a reason that says the example is to be written, and not while the AI is down.

**Changed: an instruction event means the idea could be read, and each fail can be answered.** The same instruction was one event a day, so pages opened in the morning swallowed the visit after a fail that afternoon, and the next activity sent the student back to the same reading for the rest of the day. The key now also holds the latest fail of that day: one event a day, and one more after each fail (`instruction.ts`). The weight stays 0 (D20). The reader records a pointer only when a passage with one of the concept's claims is on the page, and the explainer only when its text for the concept is written. So that no student waits for a passage that never shows, the next activity sends a student to the pages only for a claim whose passage the reader shows: a claim keeps the id of its chunk when a file is read again and its chunks are written anew (`next-activity-server.ts`).

**Changed: a practice problem has an id of its own.** Hints, checks, "I don't know", progress, drafts and the links back into practice were kept under the problem's position, some with its title, and a rewrite uses both again, so what a student did on an old problem could land on the new one. Each problem now gets an id when it is written (`examples.py`), stored with it, and everything is kept under that id. A problem stored before this has its position as its id ("0", "1"), read in one place (`content.ts`). That is what its stored keys already held, so no data is changed, and generated ids never look like it. What replaces it may have the same position, so progress and drafts kept under a position are read only when the title they were kept for is the same, and a page that saves progress or asks the tutor about such a problem sends the title it shows: the server refuses the request when another problem is there now (`namedProblem` in `practice-keys.ts`, one rule for all of them). A tab still showing the old problem also stops writing to the progress kept in the browser once another tab has loaded the new one. Whatever is refused because the problem was replaced (a save, a check, a hint, an "I don't know", a question to the tutor) shows one notice, "This practice changed", with a Reload button (`practiceReplaced` in `practice-progress.ts`); before, only the tutor's buttons said so. A half-written practice draft from before this names no title, so on a problem stored without an id it is not read back. A tutor reply that arrives after its problem was replaced is refused, checked under a lock on the practice row in the transaction that would store it. Replacing practice still deletes the old problems' tutor states in the same transaction (`jobs.py`). A link back to a problem that is gone or finished opens the list to choose from, never another problem.

**Changed: progress on a practice problem has a version and a run, and a state that would undo something is not saved.** The same problem can be open in two places, and a page can show a row from before the last save (the next page was drawn before the save arrived, or the router kept it for the Back button). Each save now raises the row's `version` by one. Each "Start over" begins a new `run`, with an id made up by the browser that does it. The browser remembers, for each problem, the newest version it has seen, the run its work is in, and whether it holds a change the server has not answered (`HeldRow` in `practice-keys.ts`). On load:

- A change the server has not answered stands and is sent again, with the version it was made on, while the row is in the same run. A newer row can be this browser's own save whose answer was lost, so the server decides.
- A newer row of another run wins, and so does any newer row when nothing is unanswered. So a problem started over on another device stays started over.
- A row older than the one seen is ignored.

A save names its version and its run. One made on an older version is accepted when it is in the row's run and still holds everything the row does (the steps, the help used, and an answer to "What tripped you up?"), because then nothing is undone. It does not matter how many answers were lost on the way back. Otherwise the server stores nothing and answers with the row as it is; the browser takes it, and says so when that costs the student something. A "Start over" takes work away, so it is only accepted on the current version. The run is needed for a "Start over" whose own answer was lost: by the versions alone it looks the same as one made on another device. A new run named on the current version starts the problem over even when the "Start over" itself never arrived, and the steps that come with it follow. The first request that names the run does this, a save or a request to the tutor: it empties the row and deletes the tutor's record of the problem. All of that record is about the old run, because a check made in the new one names it and so arrives after the record is emptied. (The exception is a check made while a save is on its way, which names no run: the "Start over" that follows it deletes it, as before.) Alternative: keep the record and sort the checks into runs later. Rejected: a check does not say which run it was in once it is counted. When no save of the problem has arrived yet there is no row to empty, so the empty row is made in the new run. A request that begins a run and is then refused for another reason (an empty check, or help that needs an attempt first) still leaves the problem started over, because the student did press "Start over". The evidence already written for the old run stays, as with every "Start over". One limit stays: when the answer to a save is lost and the student then starts over, the server cannot tell the stored save from another device's, so that "Start over" is refused and the old work comes back. A second press works. Alternative: an id for every save, remembered on the row. Rejected: it recognises only the last save, where the run and the content cover any number.

The notice "That change could not be saved" shows when taking the server's row costs the student something: work on a step, a further hint or an answer the row lacks, or a "Start over" that is undone. When the row holds all of it and more, the page takes the row and says nothing. The same goes for a change that was still unanswered when the page is opened and is dropped because the problem was started over elsewhere; the notice then waits in the practice view until it is dismissed or the topic is opened again.

The tutor's requests name the version and the run too. A check, a hint or an "I don't know" from a page whose run is over is refused, because it would count in the new run. Within a run it is accepted even when the version is behind, because a check is recorded before its save. While a save of the page is on its way the request names neither, and only the save is checked.

If a row's version ever goes down (a database restored from a backup, a row deleted by hand), the browser shows its own newer state until the next change to that problem, which is refused and brings the server's row. Nothing in the product lowers a version, so this is left.

A page opened before this change sends no version. Its saves are accepted under the older rules (a solved step cannot be taken back, a start over always counts), because that page's code treats a refusal it does not know as an answer and would lose the work without a word. It ends when the page is reloaded. Existing rows start at version 1. Alternative: compare `updatedAt`. Rejected: settling an open miss also writes the row, without changing what the student did. Alternative: join the two states. Rejected: a joined state cannot say "started over". Cost if wrong: of two devices working on one problem at the same time, the later save is refused and that student repeats a step.

**Changed: the prerequisite's drill counts for the idea it is for.** Rule 7 drills a weak prerequisite when an idea has gone badly twice, but looked for the drill under the failing idea, so a prerequisite still weak after its drill was drilled again without end. The drill now carries the failing idea (`?concept=P&for=C`). It counts once it is finished, or when its questions could not be made; one left half done is offered again. With the AI down it is offered only when its questions are already on hand; otherwise the rules go on to the next step (`next-activity.ts`, `review-bank.ts`). In the same way, when the newest request to write worked examples failed, and it failed after the idea's last fail, writing them is not offered again until the idea fails again: the idea's pages stand in, once, and then the later rules go on. The time that counts is when the request failed, not when it was made. The easier step after a miss and the support after a practice problem follow the same rule, and offer it only while the AI is up (`example-offer.ts`, used by all three).

**Changed: no dead ends on a detour.** Stored examples that cannot be read count as written but covering nothing, so nothing sends a student to a screen that has none to show. When a detour's content is being written, has failed or cannot be written now, the way back to practice is shown under that screen. And every link to read about an idea again goes through one lookup (`concept-passages.ts`), and what it gives gets less exact before it is left out: the first claim on a passage the reader shows, as a link that opens there; else the page of the first claim whose chunk still exists (or that never named one), as a link to the reader, when that page of that file is one the topic's reader shows; else no link. Where one link stands for several ideas (the quiz's "Review the first missed idea", the line after a problem with nothing solved), one that opens at a passage comes before one that only names a page; on the quiz an explanation already written comes between them. Only the first kind is a reason to send a student back to read (the next activity, the support after a practice problem, the map's lead), because only a passage on the page records that the idea was read again.

**Not taken.**
- "Are you sure?" on right answers. A practice answer is checked against the key, the later-day gate on a new item is the stronger test of whether it holds, and a challenge to a right answer slows a student who knows it. Revisit if the tutoring eval shows right answers that were guesses.
- Explaining only after two or three failed attempts. Show answer opens after one attempt; under D19 the cost of asking is the step's first-try record, so trying first never loses.
- "Harder" and "easier" commands. Difficulty follows the evidence, "A harder one" follows a clean problem, and an easier step is offered after a miss (`easierStep`).

**Not measured.** No model call; this is app logic, covered by `practice-next.test.ts`, `practice-state.test.ts`, `onward.test.ts`, `instruction-server.db.test.ts`, `next-activity-server.db.test.ts`, `practice-tutor.db.test.ts` and the e2e in `v31-practice.spec.ts`.

## What a model call is billed at (2026-12-28)

The price table in `ai-service/app/services/llm/usage.py` decides what each call takes from a student's daily allowance. It was checked against Anthropic's pricing page and three things were wrong.

- **Sonnet 5.5 cache reads were billed at $0.20 per million tokens; the price is $0.10.** Practice tutoring and recall grading run on Sonnet, so students who reused a cached prompt were charged too much. Rows already in the ledger are not changed: an allowance lasts one day.
- **Haiku 5.5 costs five times as much for a prompt over 100,000 tokens** (cache reads and writes count toward the length), and the table had only the lower price. With the default settings no Haiku call is known to be that long: the only calls allowed past that length are the course planner's, and they run on Opus. The higher price is there so the count stays right if the planner is ever set to Haiku.
- **A reply from a fallback model is billed at that model's price.** When Opus 5.5 or Sonnet 5.5 declines a request, the API may answer with Opus 5, Opus 4.8 or Sonnet 5. They had no price, so such a reply was billed at the highest price in the table, which was below what the two Opus models cost.

**Declined attempts (same day, follow-up).** When a model declines and another answers, Anthropic bills each attempt at its own model's prices, but the reply's main token counts cover only the attempt that answered. The app read only those. It now reads the list of attempts (`usage.iterations`), prices each one and records the sum, in the ledger, the job totals and the cost stored with an Ask reply.

- A refusal part way through a reply is billed. A refusal before any output is billed only in some categories (`bio`, `frontier_llm`, `reasoning_extraction`), though it reports its tokens either way. The app follows that list, so a student no longer pays for a refusal Anthropic did not bill. A category the app does not know counts as billed: the daily limits protect real money, so a mistake should not hide spend.
- When the list of attempts is there, it alone is priced. After a refusal part way through a stream the main counts can still be those of the model that declined, because the last event may repeat only the output count.
- **A stream is billed once, however it ends.** The three calls the app streams (Ask replies, voice and tutor turns, and long generation calls) keep the latest figures as each event arrives and settle them when the stream finishes, fails, is cancelled or is closed by its reader. The ledger and the job totals both get that figure. Before, a job's totals left out any stream that was cut off.
- **A stream that ends without its closing event is a failure.** The app used to keep whatever text had arrived as a finished reply. It now fails like a lost connection, so a cut-off Ask answer is not stored as complete, and it is billed for what it reported.
- **`calls` counts calls; `attempts` is a new count next to it.** A call that one model declined and another answered, or that broke off and was sent again, is one call and two attempts, so old and new job rows can be compared.
- The cost stored with an Ask reply is rounded once for each model call, as its ledger row is, so the two agree. When a second draft of a checked reply fails, the cost reported with the error has the first draft and its check in it. That figure is reported only: a failed question is not kept, so the ledger is where its cost stays. Voice, practice tutoring and recall store no cost of their own.
- Known limit: a stream that is cut off before its last event has reported its input but not what it wrote, and after a refusal part way it has reported only the first model's input. It is billed for that much. The later figures never arrive.

## An overload inside a stream is tried again (2026-12-28)

An overload or server error can arrive after a stream has opened. The SDK reports it with the stream's own status, 200, and does not try again. The app read it as a rejected request, so the student was told the request could not be taken and a job was not retried.

- It now counts as "model unavailable", by the error's type (`overloaded_error`, `api_error`, `timeout_error`; `rate_limit_error` is a rate limit). The request is sent again after the same waits the SDK uses, and the two share one limit of four retries.
- **Only while none of the reply has been shown.** A second reply would not go on from the first, so once a student has text the call fails as interrupted. A long generation call, and an Ask reply that is checked before it is sent, show nothing until they end, so they are tried again at any point.
- What the broken-off request reported is billed with the call, in one ledger row. The app cannot see whether Anthropic charges for it. Counting it keeps the daily limits on the safe side.
- A practice tutor reply is not tried again once the model has written text, even if the first sentence is still being checked: its checks read the words as they arrive and stop the model early.
- A connection lost while a reply is read, or a stream that ends early, is still not sent again here. The model may have gone on writing, and billing, on the other side.

## When a model declines part way, the next one goes on from its text (2026-12-28)

When a model declines after it has started to answer, the API hands the same stream to a fallback model. The app cleared what the student had read and kept only the words after the handover, so the start of the answer was lost. Settled from documents, with no paid call:

- Anthropic's [fallback responses page](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/responses) (read 2026-12-28) says of streams: "nothing that you already received is withdrawn", "the fallback model continues", and "The fallback model continues from the first model's `text` blocks only." Its table for the next turn says to keep the `text` before the handover. The order is: text, the open block closes, a `fallback` block that opens and closes with nothing in it, then new blocks with the rest.
- The pinned SDK (1.15.0) agrees. Its final message keeps the text from before the handover, and its own version of the feature sends the first model's text back as the start of the answer and joins the next model's words to it.
- A reply that is not streamed is different: it leaves out the first model's words and the fallback model starts again. So no text comes before the handover there, and one rule covers both: the reply is all of its text.

So the student keeps what they read and the rest follows it, with citations counted from the start. The `reset` event is gone. A tool the first model called is not run, and its thinking is not sent back on the next turn, as the same page asks. The `fallback` block is sent back where it appeared, because the API checks the thinking around it by its place. It is accepted only with the fallback beta, so a voice or tutor turn whose conversation holds one sends the beta even on a model that has no fallback. A stored voice message with nothing left but that block is dropped, as an empty one is.

## Load speed: what loads when, and what is read once (2026-12-28)

**A page loads the code for what it shows.** Each step of a topic (warm-up, read, recall, practice, quiz) is its own file, and the page downloads the one that is open (`features/topic/lazy-views.tsx`). The others are fetched when the browser is idle, so moving to the next step does not wait. The command palette's list and the sign-out code load the same way (`components/shell/command-palette.tsx`, `lib/auth/browser.ts`). Cost if wrong: a student who switches step in the first moments, on a slow connection, waits for one small file.

**Ctrl+K opens at once, before its list is here.** The dialog opens with a search box of its own, so what is typed next goes into it and not to the page's shortcuts (a digit switches the study step). When the list arrives it takes over the text, with the caret where it was; it waits while a word is still being composed. If the list cannot load, the dialog says so and stays open.

**The server's text stays on screen until its code is here.** A page arrives with its text already written; the Markdown code for it comes later. React drops that text and shows the grey placeholder when something above it updates in between, which put every passage of the reading page away for about a second. So the top bar's slots live in a store instead of a changing context value (`components/shell/slots.tsx`), the Markdown wrappers are memoised (`components/ui/lazy-markdown.tsx`), and the claims a study step makes as it opens are transitions. The step's own file has the same gap, and there any context change above it counts, whoever reads it. So the topic's jobs and preparation and the AI status change in transitions too, and which of the shell's overlays is open (palette, phone menu, shortcuts) is a store, because an overlay must open at once. New state above the study pages follows the same rule: a transition when the page changes it by itself, a store when it must show at once. A transition is not just a lower priority here: React holds the change back until the step's code has arrived, however long that takes, so nothing the student is waiting to see may depend on one.

**Typing before the page is ready counts.** A field is on screen before its code. A small script in the page's head notes what is typed in that time (`config/early-typing.ts`), and the shared text box, the shared input and the Ask box take it from there once they are live (`lib/hooks/use-early-typing.ts`); a new text field should use one of them. The script is needed because React writes the server's text back into a text area that arrived with some (an Ask question from a link, a course description), so the field itself no longer has the student's words. They hand the text to the field's `onChange`. They write to the field only in that one case, because a write breaks a word that is still being composed (Chinese, Japanese and Korean input) and the undo history; there a word still being composed can come out twice, and undo starts again from that moment. The text is saved as a draft at once: `useServerDraft` keeps what is set or cleared before its engine has started and passes it on. Cost if wrong: text typed over a saved draft that had not shown yet replaces it, as it does after the page is ready.

**A draft that is cleared and typed again at once is a new draft.** A clear used to wait for the save that was out and then took whatever was in the box, and its delete removed any draft it found, so text typed again within about half a second could be gone after a reload. A clear now counts from the moment it is made. The server keeps the row of a cleared draft, empty, and goes on counting its version (`lib/drafts/draft-store.ts`), so a version never means two drafts. Every save and delete names the version it is for, and one that arrives late is refused or does nothing. A cleared row reads as no draft, is not part of a user's 500 drafts, and goes after 14 days like any other (at most 500 are kept). A tab from before this change still works: it deletes without a version and starts again from 0. Each browser tab numbers its saves and clears in one count, and the server gives the version it makes that same number. A clear takes what was numbered before it and a save is numbered after every earlier clear, so a late clear of the same tab cannot take what was typed after it, the same words included. Text that is on the server but numbered below the tab's newest save or clear is not shown as saved: it is written again. The tab also remembers the number and a hash of each save it had no answer for: such text on the server is our own older text and never wins over what was typed after it, although the server dated it later. The count lives in the tab's session storage, so without that storage it holds only until the page is left. The server counts at most 10,000 ahead of the stored version, so a made-up number cannot use a draft's versions up. Leaving the page right after a clear sends the delete once more, in a way that outlives the page. Anything that reads `study_drafts` directly must skip rows whose payload is JSON null. A clear that ends only this page's text (`keepNewer`, used when an answer is graded) no longer waits for the draft to load, except when the page has no text yet: then what loads is the text to end, and if the page is left before that, the old text shows again. An answer can also be graded after its page was left, while the same page is open again (a quick check). The new page then drops the text it took from the tab's storage instead of saving it again, unless the student has changed it. One case stays open: if the tab is reloaded while the left page still waits for the answer to its own save, that clear is forgotten, and the text shows as a draft until it is cleared or expires. Cost if wrong: numbers say which came first in one tab only, so an ordinary clear can take text another tab or device saved under a number the clear still reaches.

**Validation schemas stay out of browser files.** zod is for the server's edges. A schema that a route uses lives in its own file (`plan-settings-schema.ts`, `answers-schema.ts`, `draft-payloads.ts`), so a component that needs only a constant or a type from beside it does not bring zod to the browser. The same goes for `figure-base.ts`, which used to sit in a file that brings the Markdown parser.

**A list page reads its topics together.** Topics, Map and Review ask for all topics' learning state in one set of queries (`loadTopicLearningStates`, `conceptPointers`, `loadQuizQuestionSetsOf`), so the number of queries does not grow with the course. A new reader of learning state takes a list of topics; the version for one topic calls it with a list of one.

**A job is found by topic through one expression.** The topic is a field inside the job's input. The index `processing_jobs_input_topic_id_idx` is on `input_data #> '{topicId}'`, which is what Prisma writes, and the AI service's SQL uses the same expression. A foreign key gets an index even when no page reads by it, because deleting the row it points at does.

**How long browsers keep our own files.** Screenshots and icons for a day, and the analytics script for an hour; both may then be shown once more while the browser checks for a new one. A changed screenshot under the same name can therefore look old for a day, and on one visit after that. Give it a new name if that matters.

**The AI service loads both embedding models at start.** The search model used to load inside the first question after a deploy. It now loads in the background with the exam check's model. The health check does not wait for them, so a deploy takes no longer.

## Headings the PDF reader lost (2026-12-28)

Two faults made a section of a PDF disappear from the chunk headings, so its text was filed under the section before it. Both were found when the retrieval eval's topics stopped matching.

- **A heading right under a figure caption became the end of the caption.** The parser writes a heading on the line after the paragraph above it, with no blank line, and the caption reader took everything up to the next blank line. A heading is now always a block of its own, and a caption ends at the first line that starts another block (a heading, a list item, a table row, a quote or code). On 64 Biology 2e pages this gave back 5 headings; the same check on 92 Psychology 2e and 93 Python pages found none lost this way.
- **A page read from its text layer had no headings.** This is the read used when the parser returns too little of a page, and what a student gets for such a page when its image cannot be read. Its lines now carry the heading level their font size has in the whole document, from the same table the normal read uses, so a level means the same on every page. Code is fenced by its monospaced font: before, a Python comment ("# Use float() ...") became a section title. The words and their order did not change on any of the pages checked.
- **Two kinds of large text on such a page are not headings.** The text layer is in the order things were drawn, and a book can draw a box's label ("TRY IT") after the page's text. That label then sat at the end of the page and became the section of the sentence that goes on overleaf. A line that sits above the text before it in its column is now plain text. And when lines in a heading size add up to more than a heading can be (120 characters), they stay as lines: a page set wholly in large type used to become one long line. Cost if wrong: a real heading that a file draws late is plain text, and its passage goes under the section before it.

Bold text in the body size is still not a heading, as in the normal read, and the outline and structure tags are not used: the font sizes gave every section heading on the pages checked. Chunks already stored keep their old headings until the file is read again.

## Only real headings are headings, and a heading always starts its section (2026-12-28)

A file's page text is markdown, where a line that starts with "# " is a heading. Two faults came from that, and both put passages under the wrong section name.

- **Text that starts with "# " became a heading.** "# of buckets is fixed" in a Word file, on a slide, in speaker notes or in a PDF started a section of that name, and the real headings after it could end up under it. Each reader now marks the headings it writes (a Word heading style, a slide title, a heading font size, a heading block of the image reader). Any other such line outside a code block is stored as `\# of buckets`, which the page shows as "# of buckets". A model's quote matches with or without the backslash, and a section label and the embedder get the text without it. The same holds behind a list marker, also when the bullet is still a glyph ("• # of buckets"), which becomes a "- " item only in a later step.
- **A heading right after code in a PDF started no section.** The PDF library writes the heading first and the end of the code block after it, so the heading was read as code. The block now ends before the heading. In the Python chapter used for the retrieval eval, seven headings came back ("Nested for loops", "Functions calling functions", "Using functions as values" and four practice boxes). A "# comment" inside code is still code.
- **One rule for code blocks and one list of bullets.** The heading step, the list step, figure captions and the chunker each read code fences in their own way, so a code block that itself showed "```" ended early in some of them and its "# comment" became a section. They now share `document_processor/markdown_lines.py`: a block ends at a fence of the same character that is at least as long. The notes generator and the evals (extraction score, content checks) read code blocks with it too. The web app has the same patterns in `lib/markdown/code-fences.ts`, for the reader page, the notes outline, the notes text and the step that tells money from maths. A block can also open on the line of a list item ("1. ```python"): before, its closing fence was taken for an opening one and the rest of the text for code. Such a block ends with its item, as on the page: before the first line of text that is not indented into the item. So "- ``` opens a block" in a list about markdown does not turn the rest of the text into code. On 4,000 made-up pages with blocks in and around lists, the last heading is read as the page shows it on 3,979 (3,232 before).
- **A block that starts on a list item's line and goes on at the margin is moved into the item.** On the page such an item held an empty block, and the closing fence opened one that took in the rest of the notes. The block is now indented to the item's text, for numbered items and bullets, code and `$$` maths. The web app does it before it draws a text. The AI service does it before it stores a page or notes, because it writes into them from its own reading: a fence at the end of a page, a backslash before "# of files", "- " for a bullet glyph, a check card. With the repair on the web only, that fence opened a block there and the next page was drawn as code. Both have the same rule, and the tests of both read `ai-service/tests/fixtures/item_blocks.json`. Whether an item holds a block or only names a fence is told by the bare fences after it, up to the next line that can only open a block. Other blocks use them in pairs, so an odd number means the first one closes the item's block. The words after the fence do not matter (`python title="a.py"`). Pages stored before this keep their text until the file is read again.
- **Questions with code under "Check yourself" are cards too.** Loose "Q:" and "A:" lines were joined into one-line check blocks, which broke any code between them. A pair now keeps its lines, inside a fence longer than any in it, and a line of code such as "a: int = 1" is not taken for the start of the answer.
- A file that is already uploaded keeps its stored text until it is processed again.
- Open: a model reads the `\#` in an excerpt and might copy it into a code block, where the backslash would show. Whether that happens can only be seen in a run with a paid model.
- Left for later: some running page headers stay in the text of the Python book ("5.1 • While loop 117", "142 6 • Functions").

## Notes on one line keep LaTeX that starts with "n" (2026-12-28)

Notes that arrive on one line with `\n` written out get real line breaks. That also cut `\neq`, `\nu`, `\nabla` and the like in two. What `\n` means now depends on where it stands. In prose and in a fenced code block it is a line break, whatever letters follow. In a code span it stays as written. Inside `$` or `$$` maths, the commands KaTeX knows that start with "n" are left alone, and so is the LaTeX line break `\\`. A `$$` block that closes on a line of its own also opened on one, so there the first `\n` is a line break: `$$\nu = x^2\n$$` is an equation about u, and `$$\nu = x^2$$` is about the Greek letter. The rows inside follow the same idea. Where rows are written one per line, a `\n` right after `\\`, `\hline` or `\begin{...}` is a line break when a single letter follows, so an `aligned` row that starts with u, e or i keeps its letter and one that starts with `\nabla` or `\neg` keeps its command. Spaces after the `\\` make no difference inside an environment (after `\begin{...}` they do: the first row can stand on that line); in a plain `$$` block they do, because two rows may stand on one line there (`\mu = 2 \\ \nu = 3`). An environment counts as written that way when it holds a line break that cannot be a command; `\begin{pmatrix}\mu\\\nu\end{pmatrix}` has none and keeps its Greek letters. `\\n` is never a line break, in prose or in code: it is an escaped backslash followed by "n" and stays as written. No other place in the app turns a written-out `\n` into a line break.

## Repeated questions: pairs with one key that are drawn differently stay as they are (2026-12-28)

In a check of 1,566 generated pairs with the same key, 17 were drawn differently. In each, the two texts differ only in spaces or line breaks: a line inside `$...$` that starts with "+ " or "=" (read as a list or a heading), `\$` inside maths over several lines, a line that ends in a backslash after a price, and the written-out `\n` fixed above. They are the same question typed oddly, so counting them as repeats is right, and the key rule does not change.
