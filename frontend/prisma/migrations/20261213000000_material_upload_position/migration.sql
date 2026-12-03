-- The place of a file in the batch it was uploaded with (0 for the first). Files sort by it, then by upload time, then by id,
-- so a course reads its files in the order the student chose them. Files uploaded before this column keep 0.
ALTER TABLE "materials" ADD COLUMN "upload_position" INTEGER NOT NULL DEFAULT 0;
