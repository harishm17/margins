-- Pictures, charts and diagrams of an uploaded file are kept as figures (readers plan A2a).
--
-- One row per figure of a material. The image sits in the same storage as the uploaded file, in a `figures/` folder
-- beside it (storage_path); the chunk text holds a line `![caption](figure:<key>)` at the place the figure sits, and
-- the web app finds the image by (material_id, key). The AI service replaces a material's rows whenever it chunks the
-- file again. Deleting the material deletes the rows; the objects go through the deletion queue (the material's
-- figures folder is queued in the same transaction as the material delete).
--
-- Expand only. Files chunked before this migration have no rows and no figure lines, and are not backfilled.

CREATE TABLE "material_figures" (
    "id" TEXT NOT NULL,
    "material_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "page" INTEGER,
    "caption" TEXT NOT NULL DEFAULT '',
    "mime" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_path" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "material_figures_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "material_figures_material_id_key_key" ON "material_figures"("material_id", "key");

ALTER TABLE "material_figures" ADD CONSTRAINT "material_figures_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "materials"("id") ON DELETE CASCADE ON UPDATE CASCADE;
