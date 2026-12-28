-- Foreign keys that no index started with. Deleting a course, topic or idea has Postgres look for the rows that point at
-- it, once per deleted row, and without an index each look reads the whole table, every student's rows included.
CREATE INDEX "concepts_merged_into_id_idx" ON "concepts"("merged_into_id");
CREATE INDEX "learning_signals_project_id_idx" ON "learning_signals"("project_id");
CREATE INDEX "learning_signals_topic_id_idx" ON "learning_signals"("topic_id");
CREATE INDEX "margin_notes_project_id_idx" ON "margin_notes"("project_id");
CREATE INDEX "margin_notes_topic_id_idx" ON "margin_notes"("topic_id");
CREATE INDEX "overall_quiz_attempts_overall_quiz_id_idx" ON "overall_quiz_attempts"("overall_quiz_id");
CREATE INDEX "practice_progress_topic_id_idx" ON "practice_progress"("topic_id");
CREATE INDEX "review_schedules_project_id_idx" ON "review_schedules"("project_id");
CREATE INDEX "review_schedules_topic_id_idx" ON "review_schedules"("topic_id");
CREATE INDEX "voice_drill_sessions_project_id_idx" ON "voice_drill_sessions"("project_id");

-- The newest finished jobs, whoever's they are: the Materials page's "usually about" line, and the watchdog's count of the
-- last hour's failures.
CREATE INDEX "processing_jobs_status_completed_at_idx" ON "processing_jobs"("status", "completed_at");

-- A topic's content jobs. The topic is a field of the job's input, and Prisma cannot express an index on one. The
-- expression is the one Prisma writes for `inputData: { path: ['topicId'], equals: ... }`; SQL that looks a job up by
-- topic must use it too, or it reads every job (ai-service/app/services/generation_chain.py).
CREATE INDEX "processing_jobs_input_topic_id_idx" ON "processing_jobs" (("input_data" #> '{topicId}'));
