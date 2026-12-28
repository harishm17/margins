-- The id of the practice problem a progress row is about. Rows from before problems had ids keep null: they are read by the
-- position and title they already name (frontend features/topic/practice-keys.ts, problemOfRow). Nothing is rewritten.
ALTER TABLE "practice_progress" ADD COLUMN "problem_id" TEXT;
