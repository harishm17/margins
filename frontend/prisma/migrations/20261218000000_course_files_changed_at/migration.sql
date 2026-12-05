-- When a course's files last changed: a file added, removed or moved to another status (by the web app, the AI service or the
-- reaper alike, so it is kept in one place, here). The AI service's planning sweep plans a settled course that was never
-- planned only if its files changed lately, so the first run after a deploy does not plan every old abandoned course, and a
-- change that ends no job (deleting the file that blocked the plan) still counts.
ALTER TABLE "projects" ADD COLUMN "files_changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing courses: their last file change as far as the rows say, else when the course was made.
UPDATE "projects" p SET "files_changed_at" = GREATEST(
    p."created_at",
    COALESCE((SELECT max(GREATEST(m."uploaded_at", COALESCE(m."validated_at", m."uploaded_at"))) FROM "materials" m WHERE m."project_id" = p."id"), p."created_at")
);

CREATE FUNCTION "touch_project_files_changed_at"() RETURNS TRIGGER AS $$
BEGIN
    UPDATE "projects" SET "files_changed_at" = (NOW() AT TIME ZONE 'UTC')
    WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."project_id" ELSE NEW."project_id" END);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "materials_touch_project_files_changed_at"
    AFTER INSERT OR DELETE OR UPDATE OF "validation_status" ON "materials"
    FOR EACH ROW EXECUTE FUNCTION "touch_project_files_changed_at"();
