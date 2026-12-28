-- Counts the saves of a practice problem's progress, so a browser can tell a newer row from an older one and the server can
-- refuse a save made on a row that has moved since (frontend lib/learning/practice-server.ts). Existing rows start at 1; a
-- problem with no row is at 0. "run" names the last "Start over" of the problem (empty: never started over): a save made on
-- an older version is still accepted within the same run.
ALTER TABLE "practice_progress" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "practice_progress" ADD COLUMN "run" TEXT NOT NULL DEFAULT '';
