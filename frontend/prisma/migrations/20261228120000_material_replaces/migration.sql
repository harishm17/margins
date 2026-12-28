-- The files a new file replaces (ids of the same course). The AI service deletes them in the transaction that completes the new
-- file's reading, so a replacement that cannot be read leaves the earlier copy in place. No foreign key: an id whose file is
-- already gone finds nothing.
ALTER TABLE "materials" ADD COLUMN "replaces_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
