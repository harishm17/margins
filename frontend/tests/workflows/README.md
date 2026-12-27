# Workflow suite

Whole student journeys, driven through a browser on a real course: sign up, upload, check the topics, study, review, and so on. The AI service replays recorded model answers, so a run is free and gives the same answers every time. The e2e specs in `tests/e2e` cover single features on the mock model in CI; these workflows cover the journeys between them, on real course text, and run on the box.

## Run it

```sh
# Once: the course files (kept out of the repository; see the script's header)
uv run --with python-pptx python -I scripts/workflow-files.py SOURCE_DIR OUT_DIR

# Every run: starts a stack on a fresh database, runs the workflows, prints the report
WF_FILES_DIR=OUT_DIR WF_CASSETTE_DIR=RECORDINGS_DIR scripts/workflows.sh            # all
WF_FILES_DIR=OUT_DIR WF_CASSETTE_DIR=RECORDINGS_DIR scripts/workflows.sh -g WF1     # one
```

The web app is the production build in `frontend/.next`. `scripts/workflows.sh` builds it first when a source of it changed since the last build, and `scripts/e2e-stack.sh start` refuses a build older than its sources.

The stack runs with the AI settings production has (`scripts/workflows.sh` sets them, from `.railway/railway.ts`); the recordings were made with them.

A request with no recording fails the step that made it. With `WF_RECORD=1` such a request goes to the real model and is recorded, and the runner prints what the new recordings cost. The recordings hold course text, so they stay outside the repository like the files. How a call is found, and what to do when one is missing, is in "Recordings" below.

## Steps and checks

A workflow's steps are what the student does. A step that fails stops the workflow: the journey is broken.

A check is something the plan wants true of what the student sees, such as one file order on every page, no text cut off, each thing said once, and an honest wait. Checks are soft: the workflow goes on, and each check's result goes to `WF_RESULTS_DIR/<id>.json`. `report.ts` sums them up.

`expected-failures.ts` lists the checks that fail on today's app, each with the plan item that fixes it and the finding it shows. A listed check that fails is expected. A listed check that passes fails the workflow until its line is removed, so a fix is recorded when it lands and cannot quietly regress. An unlisted check that fails fails the workflow.

## Keeping runs the same

A recording is found by its exact request or by its slot (see "Recordings"), so the course still has to reach the model the same way every run:

- One student per workflow (`wf1-student@example.com`, etc.), on a database the runner recreates.
- Fixed names: the course is "Introduction to Algorithms" and the files keep their names.
- A batch's uploads reach the server one at a time, in the order chosen (`arriveInOrder` in `harness/course.ts`). The page still shows one batch. Today the AI service lists files by arrival, so a batch arriving in any order changes the topic-finding prompt.
- A step that adds files waits for the work it would race with. For example, WF1 adds the past exam once the topics are found, because an exam added just before topic finding starts may or may not be in its prompt.
- Excerpts with equal scores come back in the course's own order (file upload order, then chunk, then id), never by random ids, so the same course reaches the model in the same order. A request that is only the same lines in another order is not a stand-in for a recording any more: it is found by its slot or it is a miss.
- Answer options and exam questions are shuffled by their own text, so a course stores its answers in the same slots on every build. Steps still choose answers by position and read names from the page, never from the course text.
- Ideas and questions that tie for a place in a review or a drill are taken in course order and in the order the questions were written, never by database row order or by their random ids, so a session asks the same questions every run.
- A day passes with `daysPass` (`harness/clock.ts`): every time stored for the student moves back by whole days in one transaction, card dates included, so reviews come due as they would the next day. The exam date stays where the student put it.
- A new topic can open on Read without its warm-up when preparation ends within a second (finding 94). `openOnWarmup` opens it again and logs a note; it goes when SW9 lands.
- Replies come at once on replay, so the page can move on sooner than it does with the real model; for example, the setup guide folds the upload area. Helpers such as `openUploadArea` open what the next step needs instead of assuming the page waited.

## Recordings

A model call is found in two steps and nothing else (`ai-service/app/services/llm/replay_provider.py`, whose docstring is the full rule):

1. By its exact request, with ids, emails and dates numbered.
2. By its slot. Each call site states what the call is about (`llm_slot("topic_quiz", topic=..., files=<byte hashes of the files behind the excerpts>, count=..., difficulty=...)`; the rules for a slot are in `ai-service/app/services/llm/slot.py`). A recording with the same method, purpose, schema and slot is the answer even when the request's bytes changed, so a fixed text extraction or files arriving in another order cost nothing. The recording is checked first: every id it names, every excerpt it cites and every quote it holds must still be in the request, or it is an invalid fixture (`LLM_REPLAY_INVALID`), which fails like a miss.

Anything else is a miss: a recording that merely looks similar is never used. The runner prints the misses and the invalid fixtures grouped by task.

Two recordings with the same slot stop the load and name both files. Keep one, or tell the calls apart in the slot (an `attempt`).

### Add a missing recording

A miss names the task and the slot (`No recording for structured purpose=... slot={...}`). Record only that call, once, into the slotted folder:

```sh
WF_RECORD=1 WF_FILES_DIR=OUT_DIR WF_CASSETTE_DIR=cassettes-logical scripts/workflows.sh -g WF11
```

Run the one workflow that made the call. Only requests with no recording go to the real model, and each is stored with its slot. The runner prints what the new recordings cost: a re-record of everything costs about $4 to $5, so record one workflow, never the suite, and check the miss list first (a miss caused by a slot that lacks an input the answer depends on is a code fault to fix in the slot, not a reason to record).

Recordings made before slots existed live in the old folder and have no slot. To give them one without a model call, replay the suite over the old folder with `E2E_WRITE_SLOTS=<new folder>`: each recording that served a call is written to the new folder with that call's slot, and a slot that two different recordings served is listed in `_conflicts.jsonl` there. Fix each conflict in the slot (what differs between the two requests is an input the slot lacks), then seed again.

### Read a contract-test failure

`ai-service/tests/test_prompt_contract.py` builds every prompt's request from a frozen input, with the same function the generator calls, and pins its hash. A failure, `the <name> prompt changed: its recordings no longer match`, means the text of that request moved: a prompt, an instruction block, or the order or wording of a field. It is a cost check, not a wording check: a changed request misses its exact recording, and is served by slot only while the old answer still fits it.

- Meant change: update the hash for that name in `EXPECTED` (the failure shows both hashes). Then check that the call has a slot recording that still fits (one replay of the workflow that uses it; a recording that no longer fits is reported as an invalid fixture). If the new prompt asks for something the old answer cannot give, re-record just that call as above.
- Unmeant change: the diff of the prompt builder is the cause; undo it.

The last test of that file reads every `llm_slot("task", ...)` in the service and fails when a task has no pinned request, so a new prompt cannot be added without one: add it to `MESSAGES` (or `FIELDS`), to `COVERS`, and its hash to `EXPECTED`.

### Not exercised

A check ends in `pass`, `fail`, `expected-fail` or `not-exercised`. Not exercised means the check could not look because the model's answer did not give it the thing to look at (for example a practice set the model wrote with no step that has answer options): the harness throws `NotExercised` (`harness/checks.ts`) or the workflow calls `checks.skipped(id, what, why)`. It is neither a pass nor a fail, and the report prints it as `NOEX`, with a count.

`not-exercised.ts` is the allow-list: each check id that may end that way, with the reason it can depend on the model. A not-exercised check that is not on the list fails the run, so a check that quietly stops looking is seen. Add a line only for a check that truly depends on model output. A thing the app itself should always produce, and cannot be found, stays a failure.

## Workflows

| Id | Journey |
|---|---|
| WF1 | A new course: a batch of lecture notes with a slide deck and a scan, the topics, a past exam, the duplicate dialog, the topic check (rename, merge) and confirm |
| WF2 | The first topic: the warm-up, reading with a quick check and a margin note, recall, practice with help and a worked example, the examples page and a quiz of every question type. After each stage every surface that shows the topic must agree on the next step, progress and minutes; every screen's model text must render and use idea names right; no button may go blank while busy, a waiting Check on a step with options asks to pick one, and a recall check keeps its result when the student opens the next prompt before it lands |
| WF3 | Review and drill: a studied topic the next day, new questions on it while it is due, today's review answered wrong with a reload and a second browser mid-session, the wait for fresh questions, the end screen, a drill from the topic's next step (or This week's focus when that is not a drill) and a practice step. No never-opened topic may be due or among the weakest, the session must stay where the student was, every wait must say about how long, the retests announced must be the retests that come, an end screen has one main action and every question offers "How sure are you?" |
| WF4 | A mock exam: one topic studied and a past exam added, then the form over that topic and two never-opened ones, the wait while the exam is written, taking it with a flag, a reload and a second browser, submitting with the never-opened topics blank, the results, and those topics the same day and the next. The exam must have one name and one score format everywhere, say "up to N", go topic by topic from choice questions to longer ones, keep flags and position, and its blanks must change no topic: no mastery, no next step, nothing due, "Not started" on the form, and "New questions on what you missed" or "Review with new questions" on one starts its warm-up |
| WF5 | Ask: the empty page and its suggestions, a suggested question, the student's own try, a citation opened, a short follow-up that leans on the conversation, a check question answered from memory and self-graded, and Ask started from an idea on the map. Source markers must follow the words they support; replies, suggestions and check cards must render; the follow-up must be answered from the files with sources; Ask must say it guides; and an idea's name must read right in Ask's sentences |
| WF6 | Voice: a drill on a studied topic answered by typing (the first question, a verdict, the next question, the end and its summary), a session left open in a tab that crashes while idle, the quick round started from Review in another tab, and Quiz me after a set of new questions. The minutes counted while idle, the offer to start here while the dead tab's session still looks open, that session once the next one starts, the round's stated size and the drill's size are compared with what the student was told |
| WF7 | Files: two lectures behind one topic, a margin note on each, an Ask answer with its sources, the topic's claims taken as a Delete or Replace took them before the fix and put back by the one-off repair, a renamed copy of a lecture, one lecture deleted, and the other replaced through the duplicate dialog and through its menu. The renamed copy must be caught; the Delete dialog must state real counts; the note on the deleted file must be kept and the answer's citation marked "source removed"; every idea must keep a claim; Replace must say what happened and keep the topic's source, claims and note; the repair must leave no idea without a claim |
| WF8 | Regenerate with work in progress: a studied topic with a margin note and its reading done, a guess typed on a worked example, working typed on a practice step and a quiz half answered; then notes, examples, practice and the quiz regenerated from the topic's menu, each asking for something other than the first preparation did (a recorded model gives back the same answer to the same request). Each dialog must say what is kept, how long it takes and its share of today's allowance; the notes dialog must speak of margin notes and the reading done; work must stay with its item or go with it, never show under a new one; the earlier quiz set's answers, the margin note and the reading must stay |
| WF9 | The allowance up to its limit: a studied topic, then Settings and the Prepare all dialog under the limit; the course's other topics opened together with a cent of the day left (the day's earlier studying is one ledger row the workflow adds); then, past the limit, a refused topic, Ask, the practice tutor, recall, voice, a new mock exam, the regenerate dialog and Settings, and a scan uploaded with a set of slides. Settings must say what is left in plain terms; the dialog must say how long and its share; how many of the jobs started together ran is printed, not checked (it turns on how long a model call takes; S2); every surface must show the same "You've used today's AI allowance" with when it resets; past the limit only the check of an uploaded file may call the model, and the scan must not be marked failed. Runs only with 25 min or more to midnight UTC, when the allowance resets |
| WF10 | Devices: one studied topic, then the twelve main screens on a 390x844 phone, an 820x1180 iPad with touch and a 1440x900 laptop, each in light and dark; then the keyboard on the laptop (the skip link, the focus after a menu, a dialog opened from it and the command palette, and a whole quiz with Tab, Space, the arrow keys, typing and Enter), and last the voice screen on the phone. Every control must be a 44 px target on the phone and the iPad; no text may be cut off without its full form; no screen may scroll sideways; axe must find nothing in either theme; the focus must come back to what opened a menu, dialog or palette; the coach's latest turn must show whole on the phone |
| WF11 | An AI outage: one studied topic; then, with every model call failing as an overloaded provider's would (`LLM_UNAVAILABLE`, staged through the fault file, `$E2E_RUN_DIR/llm-fault`), a question in Ask, "What is this asking?" in the practice tutor with working typed, a recall answer checked, a typed answer in voice practice, and a new topic opened. Every surface must show the shared message (`src/lib/ai/messages.ts`), keep what the student typed and offer a way to try again: a Try again button, or its own button still there beside the kept draft; a topic's preparation must pause and carry on by itself. Once the outage ends (the AI status row is cleared, standing in for its 5 minutes), each retry must get its answer, the open topic page must open the warm-up without a reload, and the topic's whole preparation must finish |
| WF12 | Deletion: a studied course (the warm-up, a question in Ask, the practice tutor, a recall answer) deleted from its settings; then a second course whose file is held before it is read, and the account deleted from Settings in another tab, the held job let go afterwards. Before each delete a page image is put where B8 will store them. Nothing may be left in storage under the course's or the account's folder; no row in any table may name the course, the account, its email or anything they owned (every id, looked for in the whole row: plain columns, JSON and arrays), except a deleted course's spend ledger rows, which are kept by rule; the day's spend may not fall; each dialog must give its instruction once, the confirm button's reason read out to screen readers included |
| WF13 | Editing topics after studying them: a topic studied (a margin note, a recall answer, a quiz) and due the next day, merged into another from the topic editor, and a third topic with a note deleted. Both dialogs must say what is kept; the studied topic's note must be on the merged topic and the deleted topic's note must be kept under "Notes from removed topics" and deletable there; the merged topic must hold the ideas with their review dates, the same due date and mastery, the recall answer, the finished quiz the quick round ranks by and the two topics' minutes added; the plan must name neither topic that is gone. The quick round's lobby does not list its topics, so its order is not read |
