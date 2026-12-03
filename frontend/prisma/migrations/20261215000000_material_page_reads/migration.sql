-- What the image reader returned for a page of an uploaded file (readers plan A2b).
--
-- A page read from its image costs a model call. The chunk job keeps each answer here as it arrives, so a job that waits
-- for the daily allowance (or is retried) does not pay for the same page twice. Rows are keyed by the page's place in the
-- file and a hash of the page image, so a changed file never reuses an old answer. The AI service deletes a material's
-- rows once its chunks are stored; deleting the material deletes them too.
--
-- Expand only. Nothing reads or writes the table while VISION_READ is off.

CREATE TABLE "material_page_reads" (
    "id" TEXT NOT NULL,
    "material_id" TEXT NOT NULL,
    "page_index" INTEGER NOT NULL,
    "image_sha" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "reading" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "material_page_reads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "material_page_reads_material_id_page_index_image_sha_key" ON "material_page_reads"("material_id", "page_index", "image_sha");

ALTER TABLE "material_page_reads" ADD CONSTRAINT "material_page_reads_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "materials"("id") ON DELETE CASCADE ON UPDATE CASCADE;
