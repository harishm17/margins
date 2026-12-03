-- A course copied from the sample bundle (src/lib/sample-course) says which sample it is and who made the material.
--
-- sample_key is the bundle's id; null for every course a student made. A student has at most one course per sample, so a
-- second request opens the first. Prisma cannot express the partial unique index; the web app also checks in the same
-- transaction, under an advisory lock, and the index is what holds if two requests still get past it.
-- sample_credit is the bundle's credit block as it was when the course was copied: title, authors, licence, source URL and
-- what was changed. The licence travels with the material it covers, so it is kept on the course, not looked up.
--
-- Expand only: the old web app never reads or writes either column.

ALTER TABLE "projects" ADD COLUMN "sample_key" TEXT;
ALTER TABLE "projects" ADD COLUMN "sample_credit" JSONB;

CREATE UNIQUE INDEX "projects_user_id_sample_key_key" ON "projects"("user_id", "sample_key")
    WHERE "sample_key" IS NOT NULL;
