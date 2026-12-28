-- The files a new file replaces (ids of the same course). The AI service deletes them in the transaction that completes the new
-- file's reading, so a replacement that cannot be read leaves the earlier copy in place. No foreign key: an id whose file is
-- already gone finds nothing.
ALTER TABLE "materials" ADD COLUMN "replaces_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- The AI service looks for files that still have copies to remove once a minute. The list is emptied when they go, so this
-- index holds only the files being read and the ones that could not be read. Prisma cannot express a partial index.
CREATE INDEX "materials_replaces_idx" ON "materials"("project_id") WHERE "replaces_ids" <> '{}';
