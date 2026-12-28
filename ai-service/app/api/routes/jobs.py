"""Job processing endpoints.

Each endpoint is a `@job_handler` (app/services/job_runner.py): the decorator claims the job,
keeps its lease, records LLM usage and marks it completed or failed. The functions here only
do the work and return a `JobOutcome`.
"""
import asyncio
import logging
import json
import time
from typing import Optional
from fastapi import APIRouter, HTTPException
from pydantic import ValidationError
from app.api.routes.grading import GradeQuizBody
from app.errors import describe_exception, public_message
from app.models.jobs import (
    ConceptExtractionInput,
    ConceptLinkingInput,
    ConceptRequoteInput,
    ContentGenerationInput,
    ExamGenerationInput,
    GapExplainerInput,
    JobPayload,
    MaterialValidationInput,
    ReviewItemsInput,
)
from app.services.document_processor.validator import material_role, validate_material
from app.services.document_processor.chunker import chunk_pages, NoContentError
from app.services.document_processor.parse_types import (
    ParseRefused,
    UnreadableDocumentError,
    refusal_note,
)
from app.services.document_processor.sandbox import open_document
from app.services.document_processor.storage import local_copy
from app.services.page_reader.cache import load_reads, save_read
from app.services.page_reader.reader import read_pages
from app.services.material_figures import discard_figures, figures_in_chunks, replace_figures, store_figures
from app.services.material_replace import remove_replaced_files, topics_to_requote
from app.services.embeddings.generator import embedding_text, generate_embeddings
from app.services.course_planner import NoPlannableMaterialError, StalePlanError, plan_course, plan_inputs_key, write_plan
from app.services.concepts.extractor import extract_concepts
from app.services.concepts.linker import link_unit
from app.services.concepts.requote import concepts_without_claims, requote_concepts
from app.services.content_generator import NotesGenerator, ExamplesGenerator, QuizGenerator
from app.services.content_generator.examples import ExampleType
from app.services.content_generator.gap_explainer import generate_gap_explainer
from app.services.content_generator.review_items import generate_review_items
from app.services.content_generator.warmup import generate_warmup
from app.services.content_generator.quiz import QuestionType
from app.services.exam_generator import ExamGenerator
from app.services.exam_relevance import mark_exam_relevant_topics, mark_exam_relevant_topics_quietly
from app.services.exam_style import profile_exam_material
from app.services.exam_grader import ExamGrader
from app.services.dispatch import (
    enqueue_chunking_job,
    enqueue_exam_profile_job,
    enqueue_exam_relevance_job,
    enqueue_topic_extraction_job,
    mark_undelivered,
)
from app.services.generation_chain import (
    PlannedJob,
    content_exists,
    continue_chain,
    dispatch as dispatch_job,
    plan_link_job,
    plan_relink_job,
)
from app.services.job_reaper import reap_expired_jobs
from app.services.locks import topic_lock
from app.services import ai_status
from app.services.job_runner import (
    JobContext,
    JobOutcome,
    PermanentJobError,
    create_job,
    job_handler,
    parse_input,
)
from app.db.connection import UTC_NOW, execute_one, execute_update, execute_in_transaction, json_value
from app.config import settings

logger = logging.getLogger(__name__)
router = APIRouter()


@router.post("/jobs/reap")
async def reap_jobs():
    """Fail expired jobs that used all their attempts and re-dispatch the others.

    The same pass runs periodically inside the service; this is for an external cron.
    """
    return await reap_expired_jobs()


@router.post("/jobs/validate-material")
@job_handler(
    job_type="validate_material",
    label="Validation",
    default_error_code="VALIDATION_FAILED",
    stage="validating",
)
async def validate_material_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Validate an uploaded file, then start chunking it."""
    input_data = parse_input(MaterialValidationInput, payload.data)

    material = await execute_one(
        """
        SELECT id, gcs_path, filename, category
        FROM materials
        WHERE id = $1
        """,
        input_data.materialId,
    )
    if not material:
        raise PermanentJobError("Material not found", "MATERIAL_NOT_FOUND")

    # A storage or network error raises here and fails the job as retryable: only the file's
    # content can make a material invalid.
    validation_result = await validate_material(
        material_id=material["id"],
        storage_path=material["gcs_path"],
        filename=material["filename"],
        category=material["category"],
    )

    # The role is decided here, once: the student's category for a syllabus or past exam, else
    # what the validator says the file is. The student can change it at any time, also while this
    # job runs, so the validator's answer is stored only over the role the upload started with.
    await execute_update(
        f"""
        UPDATE materials
        SET validation_status = $1,
            validation_notes = $2,
            role = CASE WHEN role = $8 THEN $3 ELSE role END,
            validated_at = {UTC_NOW},
            metadata = COALESCE(metadata, '{{}}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('pageCount', $5::int, 'imagePages', $6::int, 'sha256', $7::text))
        WHERE id = $4
        """,
        validation_result.status,
        validation_result.notes,
        material_role(material["category"], validation_result.kind),
        input_data.materialId,
        # How long the file takes to read depends mostly on these (the web app's upload estimate).
        validation_result.page_count,
        validation_result.image_pages,
        validation_result.file_sha256,
        material_role(material["category"], None),
    )

    # The chunking job is created before this one is marked completed, so a client that sees
    # validation finish can already find it. It is dispatched once this job is completed.
    start_chunking = None
    if validation_result.status == "valid":
        chunk_job_id, created = await create_job(
            user_id=job.user_id,
            project_id=job.project_id,
            job_type="chunk_material",
            stage="chunking",
            input_data={"materialId": input_data.materialId},
            target_key=f"chunk:{input_data.materialId}",
        )
        if created:
            async def start_chunking():
                try:
                    await enqueue_chunking_job(chunk_job_id, input_data.materialId)
                except Exception as exc:
                    logger.error("Could not dispatch chunking job %s: %s", chunk_job_id, exc)
                    await mark_undelivered(chunk_job_id, describe_exception(exc))
        else:
            logger.info("Chunking job %s already active for %s", chunk_job_id, input_data.materialId)

    return JobOutcome(
        result={
            "validation_status": validation_result.status,
            "notes": validation_result.notes,
        },
        after=start_chunking,
    )


async def _start_topic_extraction(project_id: str, user_id: str) -> None:
    """Start topic extraction once the project's uploads have all been processed.

    Called after a chunk job completes, and by the reaper for a course never planned (`plan_settled_courses`). It
    waits while any material is still uploading or being validated, or has a validate/chunk job in flight; a valid
    material with no chunks does not block it. A file still uploading counts: a plan made without it was made again
    when it landed, replacing the list the student was checking.
    Two chunk jobs finishing together may both get here: the unique target key lets only one
    extraction job exist.
    """
    state = await execute_one(
        """
        SELECT
            NOT EXISTS (
                SELECT 1 FROM materials
                WHERE project_id = $1 AND validation_status IN ('uploading', 'pending')
            ) AS all_validated,
            NOT EXISTS (
                SELECT 1 FROM processing_jobs
                WHERE project_id = $1
                  AND job_type IN ('validate_material', 'chunk_material')
                  AND status IN ('pending', 'processing')
            ) AS none_in_flight,
            EXISTS (
                SELECT 1 FROM material_chunks mc
                JOIN materials m ON m.id = mc.material_id
                WHERE m.project_id = $1
            ) AS has_chunks
        """,
        project_id,
    )
    if not (state["all_validated"] and state["none_in_flight"] and state["has_chunks"]):
        return
    # Plan again only when what a plan is made from changed. A past exam adds nothing to plan from, and planning the
    # whole course again for it (before Confirm every plan is a full one) replaced the list the student was checking
    # with a different one (production walk, 2026-12-03). "Find topics again" still plans on request.
    last = await execute_one(
        """
        SELECT result_data->>'inputs' AS inputs FROM processing_jobs
        WHERE project_id = $1 AND job_type = 'extract_topics' AND status = 'completed'
        ORDER BY completed_at DESC LIMIT 1
        """,
        project_id,
    )
    if last and last["inputs"] and last["inputs"] == await plan_inputs_key(project_id):
        logger.info("Project %s: nothing new to plan from, topics left as they are", project_id)
        return

    topic_job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="extract_topics",
        stage="extracting",
        input_data={"projectId": project_id},
        target_key=f"extract:{project_id}",
    )
    if not created:
        logger.info("Topic extraction %s already active for project %s", topic_job_id, project_id)
        return

    logger.info("All materials processed for project %s, starting topic extraction", project_id)
    if not settings.llm_configured:
        # Fail the job here rather than letting the dispatcher retry a missing key.
        await execute_update(
            f"""
            UPDATE processing_jobs
            SET status = 'failed',
                error_code = 'LLM_NOT_CONFIGURED',
                retryable = FALSE,
                error_message = $2,
                completed_at = {UTC_NOW}
            WHERE id = $1
            """,
            topic_job_id,
            public_message("LLM_NOT_CONFIGURED"),
        )
        return
    try:
        await enqueue_topic_extraction_job(topic_job_id, project_id)
    except Exception as exc:
        logger.error("Could not dispatch topic extraction %s: %s", topic_job_id, exc)
        await mark_undelivered(topic_job_id, describe_exception(exc))


# Chunks are embedded and inserted in batches, so one big file never holds everything in one call.
EMBED_BATCH_SIZE = 64
INSERT_BATCH_SIZE = 500


async def _mark_material_invalid(material_id: str, note: str) -> None:
    await execute_update(
        f"""
        UPDATE materials
        SET validation_status = 'invalid',
            validation_notes = $1,
            validated_at = {UTC_NOW}
        WHERE id = $2
        """,
        note,
        material_id,
    )


# The stage the status line shows while pages are read from images: `reading_images:<done>/<total>`.
READING_IMAGES_STAGE = "reading_images"
# The stage is written at most this often while pages come back (each write is a round trip).
STAGE_WRITE_SECONDS = 2.0


async def _read_pages_from_images(extracted, material_id: str, job: JobContext) -> list[int]:
    """Read the pages that the text read cannot read from their images (see app/services/page_reader), putting the reads
    into `extracted`. The numbers of the pages that could not be read come back. Reports its progress as the job's stage."""
    total = len(extracted.image_pages)
    if total == 0 and not any(page.image_reason for page in extracted.pages):
        return []
    last_written = 0.0

    async def progress(done: int, of: int) -> None:
        nonlocal last_written
        now = time.monotonic()
        if done < of and now - last_written < STAGE_WRITE_SECONDS:
            return
        last_written = now
        await job.set_stage(f"{READING_IMAGES_STAGE}:{done}/{of}", 10 + int(28 * done / max(of, 1)))

    if total:
        await job.set_stage(f"{READING_IMAGES_STAGE}:0/{total}", 10)

    async def keep(index: int, sha: str, model: str, read) -> None:
        await save_read(material_id, index, sha, model, read)

    summary = await read_pages(
        extracted, cached=await load_reads(material_id), on_read=keep, on_progress=progress
    )
    logger.info(
        "Image reads of material %s: %d read, %d kept their text read, %d not read",
        material_id, summary.read, summary.kept_text, len(summary.not_read),
    )
    return summary.not_read


async def _store_image_read_outcome(conn, material_id: str, pages_not_read: list[int]) -> None:
    """In the transaction that stores the chunks: tell the student which pages could not be read from images (or clear an
    earlier note), and drop the kept answers, which have done their job."""
    await conn.execute("DELETE FROM material_page_reads WHERE material_id = $1", material_id)
    if pages_not_read:
        await conn.execute(
            "UPDATE materials SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('pagesNotRead', $2::jsonb) "
            "WHERE id = $1",
            material_id,
            json.dumps(pages_not_read),
        )
    else:
        await conn.execute("UPDATE materials SET metadata = metadata - 'pagesNotRead' WHERE id = $1", material_id)


@router.post("/jobs/chunk-material")
@job_handler(
    job_type="chunk_material",
    label="Chunking",
    default_error_code="CHUNKING_FAILED",
    stage="chunking",
    # Pages are read from images, and a scan page waits for the allowance like other AI jobs. The job has no
    # `uses_llm`: a file with a text layer must still be read when the allowance is used up.
    wait_for_ai=True,
)
async def chunk_material_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Split a validated file into chunks and embed them."""
    input_data = parse_input(MaterialValidationInput, payload.data)

    material = await execute_one(
        """
        SELECT id, gcs_path, filename, project_id
        FROM materials
        WHERE id = $1
        """,
        input_data.materialId,
    )
    if not material:
        raise PermanentJobError("Material not found (deleted)", "MATERIAL_NOT_FOUND")

    replaced: list = []

    async def remove_replaced(conn):
        # The file is ready from this commit on, so this is when the copies it replaces go.
        # Set, not added to: a deadlock runs this step again.
        replaced[:] = await remove_replaced_files(conn, input_data.materialId)

    # For development without processing enabled, skip actual PDF processing
    if settings.is_development and not settings.ENABLE_PROCESSING:
        logger.info("[DEV] Simulating chunking for material %s", material["id"])
        return JobOutcome(
            result={"chunks_created": 0, "note": "Development mode"},
            response={"dev_mode": True},
            on_complete=remove_replaced,
        )

    read_images = False
    try:
        # The source file is a local copy for the length of the job; downloaded copies are
        # deleted when the block exits.
        async with local_copy(material["gcs_path"]) as local_path:
            # The file is read in a limited child process (see sandbox.py). Its page images stay in the parse's work
            # folder until the block exits, and the image reader reads each one when its call starts.
            async with open_document(local_path, material["filename"], markdown=True) as extracted:
                pages_not_read = await _read_pages_from_images(extracted, input_data.materialId, job)
        read_images = any(page.image_reason for page in extracted.pages)
        chunks = await asyncio.to_thread(chunk_pages, extracted.pages)
        if len(chunks) > settings.PARSE_MAX_CHUNKS:
            raise ParseRefused("too_many_chunks")
        logger.info("Created %d chunks from material %s", len(chunks), material["id"])

        await job.set_stage("embedding", 40)
        # An embedding failure fails the job (and it is retried): chunks stored without
        # vectors would be invisible to semantic search while the job claimed success.
        # The heading path is embedded with the text; the stored chunk_text is unchanged.
        texts = [embedding_text(chunk.section_hierarchy, chunk.chunk_text) for chunk in chunks]
        embeddings: list = []
        for start in range(0, len(texts), EMBED_BATCH_SIZE):
            embeddings.extend(await generate_embeddings(texts[start : start + EMBED_BATCH_SIZE]))
        if len(embeddings) != len(chunks):
            raise RuntimeError(
                f"Embedding returned {len(embeddings)} vectors for {len(chunks)} chunks"
            )
        logger.info("Generated %d embeddings", len(embeddings))
    except (ParseRefused, UnreadableDocumentError) as exc:
        # A refused or unreadable file is a content problem: retrying cannot help, and the
        # student sees a fixed note, never the parser's words.
        note = refusal_note(exc)
        await _mark_material_invalid(input_data.materialId, note)
        raise PermanentJobError(note, "MATERIAL_UNREADABLE") from exc
    except NoContentError as exc:
        # A file with no text to chunk is a content problem: retrying cannot help, and the
        # material must not stay "valid" with zero chunks.
        await _mark_material_invalid(
            input_data.materialId, "No readable text could be extracted from this file."
        )
        # When pages were read from their images as well, the advice is to check the pages are in focus; a file with no
        # page to read from an image (a blank document) gets the plain note.
        code = "NO_CONTENT_IMAGES" if read_images else "NO_CONTENT"
        raise PermanentJobError("No readable text was found in this file.", code) from exc

    # Replace the material's chunks in one transaction, so a re-run (a retry after a crash)
    # leaves exactly one set of chunks.
    records = [
        (
            input_data.materialId,
            # PostgreSQL text cannot hold null bytes
            chunk.chunk_text.replace('\x00', ''),
            f"[{','.join(map(str, embedding))}]",
            chunk.section_hierarchy.replace('\x00', '') if chunk.section_hierarchy else None,
            chunk.page_start,
            chunk.page_end,
            chunk.chunk_index,
            chunk.token_count,
        )
        for chunk, embedding in zip(chunks, embeddings)
    ]

    # The figures a chunk shows are written to storage first; the rows that point at them commit with the chunks.
    # A storage failure here fails the job (it is retried), like an embedding failure.
    stored_figures = await store_figures(
        material["gcs_path"], figures_in_chunks(extracted.figures, [chunk.chunk_text for chunk in chunks])
    )

    async def replace_chunks_transaction(conn):
        # The file's row before its chunks, as a role change and a delete take them.
        await conn.execute("SELECT id FROM materials WHERE id = $1 FOR NO KEY UPDATE", input_data.materialId)
        await conn.execute(
            "DELETE FROM material_chunks WHERE material_id = $1",
            input_data.materialId,
        )
        await replace_figures(conn, input_data.materialId, stored_figures)
        await _store_image_read_outcome(conn, input_data.materialId, pages_not_read)
        for start in range(0, len(records), INSERT_BATCH_SIZE):
            await conn.executemany(
                f"""
                INSERT INTO material_chunks
                (id, material_id, chunk_text, chunk_embedding, section_hierarchy,
                 page_start, page_end, chunk_index, token_count, created_at)
                VALUES (gen_random_uuid()::text, $1, $2, $3::vector, $4, $5, $6, $7, $8, {UTC_NOW})
                """,
                records[start : start + INSERT_BATCH_SIZE],
            )
        return len(records)

    try:
        chunks_created = await execute_in_transaction(replace_chunks_transaction, attempts=3)
    except BaseException:
        await discard_figures(stored_figures)
        raise
    logger.info("Stored %d chunks and %d figures in database", chunks_created, len(stored_figures))

    # Once every file is read the course is planned (AUTO_EXTRACT_TOPICS_ON_CHUNK, on by default); a file that adds
    # nothing to plan from does not plan it again (`_start_topic_extraction`).
    project_id = material["project_id"]

    async def after():
        # A past exam gets its style profile and its topics marked once its text is stored.
        await _start_exam_jobs(input_data.materialId, project_id, job.user_id)
        await follow_up_replaced(replaced, project_id, job.user_id)
        if settings.AUTO_EXTRACT_TOPICS_ON_CHUNK and project_id:
            await _start_topic_extraction(project_id, job.user_id)

    return JobOutcome(result={"chunks_created": chunks_created}, on_complete=remove_replaced, after=after)


async def follow_up_replaced(replaced: list, project_id: str, user_id: str) -> None:
    """What the web app starts after a Delete, for the files a new one replaced: topics a past exam made relevant are
    looked at again, and ideas left without a claim are looked for in their topic's other files. The files are gone
    whatever happens here, so a failure is logged."""
    if not replaced:
        return
    try:
        if any(row["role"] == "exam" for row in replaced):
            await start_exam_relevance_job(project_id, user_id)
        for topic_id in await topics_to_requote(project_id):
            await _start_requote_job(topic_id, project_id, user_id)
    except Exception as exc:
        logger.error("Follow-up jobs after replacing files of project %s failed: %s", project_id, describe_exception(exc))


async def _start_requote_job(topic_id: str, project_id: str, user_id: str) -> None:
    """One re-quote job per topic at a time."""
    data = {"topicId": topic_id, "projectId": project_id}
    job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="requote_concepts",
        stage="generating",
        input_data=data,
        target_key=f"requote:{topic_id}",
    )
    if created:
        await dispatch_job(PlannedJob(job_id, data, job_type="requote_concepts"))


async def _start_exam_jobs(material_id: str, project_id: Optional[str], user_id: str) -> None:
    """After a file is chunked: when it is a past exam, start the job that marks the topics it
    covers and the one that writes its style profile (both need the model, so only when one is set up).
    The role is read now, not at the start of the chunk job: the student may have changed it."""
    if not project_id:
        return
    row = await execute_one("SELECT role FROM materials WHERE id = $1", material_id)
    if not row or row["role"] != "exam":
        return
    if not settings.llm_configured:
        return  # both jobs need the model
    await start_exam_relevance_job(project_id, user_id)
    job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="profile_exam",
        stage="extracting",
        input_data={"materialId": material_id},
        target_key=f"profile:{material_id}",
    )
    if created:
        try:
            await enqueue_exam_profile_job(job_id, material_id)
        except Exception as exc:
            logger.error("Could not dispatch exam profile job %s: %s", job_id, exc)
            await mark_undelivered(job_id, describe_exception(exc))


async def start_exam_relevance_job(project_id: str, user_id: str) -> None:
    """One exam-relevance job per project at a time."""
    job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="exam_relevance",
        stage="extracting",
        input_data={"projectId": project_id},
        target_key=f"exam-relevance:{project_id}",
    )
    if created:
        try:
            await enqueue_exam_relevance_job(job_id, project_id)
        except Exception as exc:
            logger.error("Could not dispatch exam relevance job %s: %s", job_id, exc)
            await mark_undelivered(job_id, describe_exception(exc))


@router.post("/jobs/profile-exam")
@job_handler(
    job_type="profile_exam",
    label="Past exam style",
    default_error_code="EXAM_PROFILE_FAILED",
    stage="extracting",
    uses_llm=True,
)
async def profile_exam_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Write the style profile of a past-exam file (one model call). A file that is no longer an
    exam gets its profile cleared instead."""
    input_data = parse_input(MaterialValidationInput, payload.data)
    result = await profile_exam_material(input_data.materialId)
    return JobOutcome(result=result)


@router.post("/jobs/exam-relevance")
@job_handler(
    job_type="exam_relevance",
    label="Exam relevance",
    default_error_code="EXAM_RELEVANCE_FAILED",
    stage="extracting",
)
async def exam_relevance_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Mark the topics of a project that its past exams test (one model call, only when there are
    past exams and something changed). The daily budget is checked by the billing scope on that call, so
    clearing the flags after the last past exam is removed works even over budget."""
    project_id = payload.data.get("projectId")
    if not project_id:
        raise PermanentJobError("projectId required", "INVALID_INPUT")

    async def ready() -> None:
        if not settings.llm_configured:
            raise PermanentJobError("No model is configured", "LLM_NOT_CONFIGURED")
        unavailable = (await ai_status.get_status()).as_error()
        if unavailable is not None:
            raise unavailable

    return JobOutcome(result=await mark_exam_relevant_topics(project_id, before_model=ready))


@router.post("/jobs/extract-topics")
@job_handler(
    job_type="extract_topics",
    label="Topic extraction",
    default_error_code="TOPIC_EXTRACTION_FAILED",
    stage="extracting",
    uses_llm=True,
)
async def extract_topics_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Plan the course: units, topics and the sections each topic is taught from.

    The model call(s) run first and write nothing; the plan is then stored in one transaction
    (see app/services/course_planner.py). Before the topics are confirmed this plans the whole
    course; afterwards it places only the sections of files that are new, and confirmed topics
    are never renamed or deleted.
    """
    project_id = payload.data.get("projectId")
    if not project_id:
        raise PermanentJobError("projectId required", "INVALID_INPUT")

    # The student can confirm topics while the model is planning; then the plan is stale and is made
    # again from the confirmed set (a few times at most).
    written = None
    for attempt in range(3):
        try:
            plan_job = await plan_course(project_id)
        except NoPlannableMaterialError as exc:
            raise PermanentJobError(str(exc), exc.code) from exc

        if plan_job.mode == "full" and not plan_job.plan.topics():
            raise HTTPException(status_code=404, detail="No topics extracted")

        try:
            written = await write_plan(plan_job)
            break
        except StalePlanError:
            logger.info("Project %s: confirmed topics changed during planning (attempt %s)", project_id, attempt + 1)
    if written is None:
        raise HTTPException(status_code=409, detail="Topics changed while they were being found. Try again.")
    # Topics whose concepts appear in the past exams are marked; this never fails planning.
    await mark_exam_relevant_topics_quietly(project_id)
    total = await execute_one("SELECT count(*)::int AS n FROM topics WHERE project_id = $1", project_id)
    topics_total = total["n"] if total else written["topics"]

    logger.info(
        "Completed course planning (%s): %s new topics in %s units, %s sources, %s confirmed topics kept",
        plan_job.mode, written["topics"], written["units"], written["sources"], written["kept_confirmed"],
    )
    return JobOutcome(
        result={"topics_extracted": topics_total, "new_topics": written["topics"], "mode": plan_job.mode, "inputs": plan_job.inputs},
        response={"topicsCount": topics_total},
    )


_APPENDABLE_CONTENT = {"solved_examples", "interactive_examples"}
# Written to their own tables (concepts, the warm-up bank), not to topic_content.
SUPPORT_CONTENT = {"concepts", "warmup"}

# One statement, so concurrent appends cannot overwrite each other: the upsert locks the
# existing row, and Postgres re-reads it before concatenating. With $5 false (regeneration)
# the new content replaces the old.
_SAVE_CONTENT_SQL = f"""
INSERT INTO topic_content
(id, topic_id, content_type, content_data, metadata, created_at, updated_at)
VALUES (gen_random_uuid()::text, $1, $2, $3::jsonb, $4::jsonb, {UTC_NOW}, {UTC_NOW})
ON CONFLICT (topic_id, content_type)
DO UPDATE SET
    content_data = CASE
        WHEN $5::boolean
             AND jsonb_typeof(topic_content.content_data) = 'array'
             AND jsonb_typeof(EXCLUDED.content_data) = 'array'
        THEN topic_content.content_data || EXCLUDED.content_data
        ELSE EXCLUDED.content_data
    END,
    metadata = CASE
        WHEN $5::boolean
             AND jsonb_typeof(topic_content.content_data) = 'array'
             AND jsonb_typeof(EXCLUDED.content_data) = 'array'
             AND EXCLUDED.metadata IS NOT NULL
        THEN jsonb_set(
            EXCLUDED.metadata,
            '{{count}}',
            to_jsonb(jsonb_array_length(topic_content.content_data)
                     + jsonb_array_length(EXCLUDED.content_data))
        )
        ELSE EXCLUDED.metadata
    END,
    updated_at = {UTC_NOW}
RETURNING id,
    CASE WHEN jsonb_typeof(content_data) = 'array'
         THEN jsonb_array_length(content_data) END AS item_count
"""


@router.post("/jobs/generate-content")
@job_handler(
    job_type="generate_content",
    label="Content generation",
    default_error_code="CONTENT_GENERATION_FAILED",
    stage="generating",
    uses_llm=True,
    after_failure=lambda payload, job, exc: _after_failed_content(payload, job),
)
async def generate_content_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Generate content for a topic (concepts, warm-up, notes, examples, or quiz).

    The topic's types form a dependency graph (app/services/generation_chain.py): a job that carries the
    chain flags queues every type that is ready when it starts, and again once it is marked completed or
    failed. Writing a type does not touch the others, so the jobs of one topic overlap: they take the topic
    lock shared. Concept extraction rewrites the topic's concept graph and takes it exclusive, so it waits for
    the writers and none starts while it runs. The quiz is queued only after the notes and both example
    sets are stored; its own store is serialised by a transaction lock (`_save_generated_content`).
    """
    input_data = parse_input(ContentGenerationInput, payload.data)

    topic = await execute_one(
        """
        SELECT id, name, description, project_id
        FROM topics
        WHERE id = $1
        """,
        input_data.topicId,
    )

    if not topic:
        raise HTTPException(status_code=404, detail="Topic not found")

    # A run that begins with a later type (the topic already has its concepts) fans out here.
    await _plan_graph(job, topic["id"], input_data.preferences)

    async with topic_lock(f"topic:{topic['id']}", exclusive=input_data.contentType == "concepts"):
        return await _generate_and_store_content(job, input_data, topic)


async def _plan_graph(job: JobContext, topic_id: str, preferences: dict) -> None:
    """Queue and dispatch the jobs of the topic's graph (and, for a whole-course run, the next topic's) that
    are ready now. Errors are logged: planning never fails the job it runs for."""
    try:
        await continue_chain(
            user_id=job.user_id,
            project_id=job.project_id,
            topic_id=topic_id,
            preferences=preferences,
            job_id=job.id,
        )
    except Exception:
        logger.exception("Could not plan the generation run after job %s (topic %s)", job.id, topic_id)


async def _after_failed_content(payload: JobPayload, job: JobContext) -> None:
    """Runs once a generate-content job is marked failed (a failure that will be retried is still in flight, so
    nothing is decided yet). The run goes on from what has settled: a failed supporting type no longer holds back
    the types that need it, a failed required type stops its dependents, and a topic that failed to extract its
    concepts no longer holds its unit back from linking."""
    data = payload.data or {}
    topic_id = data.get("topicId")
    if not topic_id:
        return
    await _plan_graph(job, topic_id, data.get("preferences") or {})
    await _link_after_failed_concepts(payload, job)


async def _link_after_failed_concepts(payload: JobPayload, job: JobContext) -> None:
    """A topic whose extraction failed no longer holds its unit back: link the unit if it was the
    last one. Runs once the job is marked failed."""
    data = payload.data or {}
    if data.get("contentType") != "concepts" or not data.get("topicId"):
        return
    await dispatch_job(
        await plan_link_job(user_id=job.user_id, project_id=job.project_id, topic_id=data["topicId"])
    )


def _prerequisite_question_count(preferences: dict) -> int:
    try:
        return min(max(int(preferences.get("prerequisite_questions", 2)), 1), 2)
    except (TypeError, ValueError):
        return 2


async def _usable_prerequisite_id(topic, preferences: dict) -> str | None:
    """The `prerequisite_topic_id` preference when it names another topic of the same project."""
    prerequisite_id = preferences.get("prerequisite_topic_id")
    if not isinstance(prerequisite_id, str) or not prerequisite_id:
        return None
    if prerequisite_id == topic["id"]:
        logger.info("Ignoring prerequisite %s for topic %s: it is the topic itself", prerequisite_id, topic["id"])
        return None
    row = await execute_one("SELECT project_id FROM topics WHERE id = $1", prerequisite_id)
    if not row or row["project_id"] != topic["project_id"]:
        logger.info("Ignoring prerequisite %s for topic %s: not in the same project", prerequisite_id, topic["id"])
        return None
    return prerequisite_id


async def _save_generated_content(job: JobContext, topic, content_type: str, generated_content, metadata, append: bool):
    """Store what was generated and return the `topic_content` row (id, item_count).

    A quiz is stored in one transaction under a transaction-level advisory lock on the topic: the copy of a
    pre-existing single quiz into a set, the new set, and the content upsert all happen or none do, and two quiz
    jobs for one topic cannot count the sets at the same time. The new set carries the job attempt that wrote it
    (`source_job_id`), so a retry after a crash finds it and does not add a second one. `metadata` gets the set's
    id before the upsert, so the stored content points at it.
    """
    if content_type == "interactive_examples" and not append:
        # The new problems have ids of their own, so nothing reads the tutor states of the replaced ones again: they go with
        # them. A tutor write under way checks its problem under a lock on this row (frontend, `practiceProblemStands`), so
        # none is left behind.
        async def replace_practice(conn):
            saved = await conn.fetchrow(
                _SAVE_CONTENT_SQL,
                topic['id'],
                content_type,
                json.dumps(generated_content),
                json.dumps(metadata) if metadata is not None else None,
                append,
            )
            await conn.execute(
                "DELETE FROM tutor_states WHERE scope = 'practice' AND split_part(scope_key, ':', 1) = $1",
                saved["id"],
            )
            return saved

        return await execute_in_transaction(replace_practice)

    if content_type != "topic_quiz":
        return await execute_one(
            _SAVE_CONTENT_SQL,
            topic['id'],
            content_type,
            json.dumps(generated_content),
            json.dumps(metadata) if metadata is not None else None,
            append,
        )

    source_job_id = f"{job.id}:{job.attempt}"

    async def store_quiz(conn):
        await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", f"quiz-write:{topic['id']}")
        written = await conn.fetchrow("SELECT id FROM topic_quizzes WHERE source_job_id = $1", source_job_id)
        if written is None:
            # Preserve any pre-existing single quiz payload before appending the new set.
            # This keeps the original quiz visible as Set 1 instead of appearing replaced.
            existing_sets = await conn.fetchval(
                "SELECT COUNT(*)::int FROM topic_quizzes WHERE topic_id = $1 AND kind IN ('standard', 'retry')",
                topic['id'],
            )
            if not existing_sets:
                legacy = await conn.fetchrow(
                    "SELECT content_data, created_at, updated_at FROM topic_content "
                    "WHERE topic_id = $1 AND content_type = 'topic_quiz'",
                    topic['id'],
                )
                legacy_questions = json_value(legacy["content_data"]) if legacy else None
                if isinstance(legacy_questions, list) and legacy_questions:
                    await conn.execute(
                        f"""
                        INSERT INTO topic_quizzes (id, topic_id, questions, created_at)
                        VALUES (gen_random_uuid()::text, $1, $2, COALESCE($3, $4, {UTC_NOW}))
                        """,
                        topic['id'],
                        json.dumps(legacy_questions),
                        legacy["updated_at"],
                        legacy["created_at"],
                    )
            written = await conn.fetchrow(
                f"""
                INSERT INTO topic_quizzes (id, topic_id, questions, source_job_id, created_at)
                VALUES (gen_random_uuid()::text, $1, $2, $3, {UTC_NOW})
                RETURNING id
                """,
                topic['id'],
                json.dumps(generated_content),
                source_job_id,
            )
        if isinstance(metadata, dict):
            metadata["quiz_set_id"] = written["id"]
        return await conn.fetchrow(
            _SAVE_CONTENT_SQL,
            topic['id'],
            content_type,
            json.dumps(generated_content),
            json.dumps(metadata) if metadata is not None else None,
            append,
        )

    return await execute_in_transaction(store_quiz)


async def _generate_and_store_content(job: JobContext, input_data: ContentGenerationInput, topic) -> JobOutcome:
    # Nothing is cached the first time a type is generated; regenerating one (more examples,
    # a new quiz set, a regenerated note) caches the excerpt block (see content_generator/context.py).
    cache_excerpts = await content_exists(topic['id'], input_data.contentType)
    generated_content = None
    content_type = input_data.contentType
    focus = input_data.preferences.get("focus")
    append = bool(input_data.preferences.get("append")) and content_type in _APPENDABLE_CONTENT

    if content_type in SUPPORT_CONTENT:
        return await _generate_support_content(job, input_data, topic)

    # Generate content based on type
    if content_type == "section_notes":
        generator = NotesGenerator()
        result = await generator.generate_notes(
            topic_id=topic['id'],
            topic_name=topic['name'],
            topic_description=topic['description'],
            user_preferences=input_data.preferences,
            cache_excerpts=cache_excerpts,
        )
        generated_content = result['content']
        metadata = {
            'citations': result['citations'],
            'chunk_count': result['chunk_count']
        }

    elif content_type == "solved_examples":
        generator = ExamplesGenerator()
        count = input_data.preferences.get('count', 3)
        difficulty = input_data.preferences.get('difficulty_level', 'medium')

        result = await generator.generate_examples(
            topic_id=topic['id'],
            topic_name=topic['name'],
            topic_description=topic['description'],
            example_type=ExampleType.SOLVED,
            count=count,
            difficulty_level=difficulty,
            focus=focus,
            cache_excerpts=cache_excerpts,
        )
        generated_content = result['examples']
        metadata = {
            'example_type': result['example_type'],
            'difficulty_level': result['difficulty_level'],
            'count': len(result['examples']),
            'refilled': result.get('refilled', 0),
            'short_by': result.get('short_by', 0),
        }

    elif content_type == "interactive_examples":
        generator = ExamplesGenerator()
        count = input_data.preferences.get('count', 3)
        difficulty = input_data.preferences.get('difficulty_level', 'medium')

        result = await generator.generate_examples(
            topic_id=topic['id'],
            topic_name=topic['name'],
            topic_description=topic['description'],
            example_type=ExampleType.INTERACTIVE,
            count=count,
            difficulty_level=difficulty,
            focus=focus,
            cache_excerpts=cache_excerpts,
        )
        generated_content = result['examples']
        metadata = {
            'example_type': result['example_type'],
            'difficulty_level': result['difficulty_level'],
            'count': len(result['examples']),
            'refilled': result.get('refilled', 0),
            'short_by': result.get('short_by', 0),
        }

    elif content_type == "topic_quiz":
        generator = QuizGenerator()
        question_count = input_data.preferences.get('question_count', 10)
        difficulty = input_data.preferences.get('difficulty_level', 'medium')
        question_types_raw = input_data.preferences.get('question_types')
        question_types = None
        if isinstance(question_types_raw, list) and question_types_raw:
            parsed = []
            for entry in question_types_raw:
                try:
                    parsed.append(QuestionType(str(entry)))
                except Exception:
                    continue
            if parsed:
                question_types = parsed

        prerequisite_id = await _usable_prerequisite_id(topic, input_data.preferences)

        result = await generator.generate_quiz(
            topic_id=topic['id'],
            topic_name=topic['name'],
            topic_description=topic['description'],
            question_count=question_count,
            question_types=question_types,
            difficulty_level=difficulty,
            focus=focus,
            cache_excerpts=cache_excerpts,
            prerequisite_topic_id=prerequisite_id,
            prerequisite_questions=_prerequisite_question_count(input_data.preferences),
        )
        generated_content = result['questions']
        metadata = {
            'total_questions': result['total_questions'],
            'difficulty_level': result['difficulty_level'],
            'question_types': result['question_types'],
            'dropped_unsupported': result.get('dropped_unsupported', 0),
            'refilled': result.get('refilled', 0),
            'short_by': result.get('short_by', 0),
        }

    else:
        raise PermanentJobError(f"Unknown content type: {content_type}", "INVALID_INPUT")

    await job.set_stage("saving", 80)

    # Regeneration replaces the stored content; appending (examples only) adds to it.
    content_record = await _save_generated_content(job, topic, content_type, generated_content, metadata, append)
    if append and isinstance(metadata, dict) and content_record["item_count"] is not None:
        metadata["count"] = content_record["item_count"]

    logger.info("Completed content generation: %s for topic %s", content_type, topic["id"])

    # See app/services/generation_chain.py: once this job is marked completed, every type of the topic
    # that is now ready (and, for a whole-course run, the next topic) is queued.
    async def queue_next():
        await _plan_graph(job, topic['id'], input_data.preferences)

    return JobOutcome(
        result={
            "content_id": content_record['id'],
            "content_type": content_type,
            "metadata": metadata,
        },
        response={"contentId": content_record['id'], "contentType": content_type},
        after=queue_next,
    )


async def _generate_support_content(job: JobContext, input_data: ContentGenerationInput, topic) -> JobOutcome:
    """The concepts or the warm-up bank of a topic, then the jobs of its graph that are now ready. The last
    topic of a unit to get concepts also queues the unit's link_concepts."""
    content_type = input_data.contentType
    if content_type == "concepts":
        result = (await extract_concepts(topic["id"])).as_result()
    else:
        warmup = await generate_warmup(topic["id"])
        result = {key: warmup[key] for key in ("warmup_id", "total_questions", "dropped_unsupported")}
        result.update(refilled=warmup.get("refilled", 0), short_by=warmup.get("short_by", 0))
    logger.info("Completed %s for topic %s", content_type, topic["id"])

    async def queue_next():
        await _plan_graph(job, topic["id"], input_data.preferences)
        if content_type == "concepts":
            # Decided once this job is marked completed: of two topics finishing together, the
            # later one sees the other as settled.
            await dispatch_job(
                await plan_link_job(user_id=job.user_id, project_id=job.project_id, topic_id=topic["id"])
            )

    return JobOutcome(result=result, response={"contentType": content_type}, after=queue_next)


@router.post("/jobs/extract-concepts")
@job_handler(
    job_type="extract_concepts",
    label="Concept extraction",
    default_error_code="CONCEPT_EXTRACTION_FAILED",
    stage="generating",
    uses_llm=True,
)
async def extract_concepts_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Extract the concept graph of one topic: concepts, claims, edges, focus questions and
    recall prompts. It holds the topic lock exclusive: no other job for the topic runs meanwhile."""
    input_data = parse_input(ConceptExtractionInput, payload.data)

    topic = await execute_one("SELECT id FROM topics WHERE id = $1", input_data.topicId)
    if not topic:
        raise HTTPException(status_code=404, detail="Topic not found")

    async with topic_lock(f"topic:{topic['id']}", exclusive=True):
        summary = await extract_concepts(topic["id"])
    logger.info("Extracted concepts for topic %s: %s", topic["id"], summary.as_result())
    return JobOutcome(result=summary.as_result())


@router.post("/jobs/requote-concepts")
@job_handler(
    job_type="requote_concepts",
    label="Concept re-quoting",
    default_error_code="CONCEPT_REQUOTE_FAILED",
    stage="generating",
    uses_llm=True,
)
async def requote_concepts_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Give the concepts of one topic that lost all their claims (a file was deleted) new claims from the topic's
    remaining files, keeping their ids. It holds the topic lock exclusive, like the extraction.

    A file deleted while the job runs finds this job active and starts none, so once the job is completed it looks
    again: a concept that lost its claims after the job started gets a new job. Concepts the job was given and could
    not quote are not retried by this (the repair script covers them), so this never loops."""
    input_data = parse_input(ConceptRequoteInput, payload.data)

    # The job runner has already checked that the job's user owns topicId and projectId (assert_job_owns_payload).
    topic = await execute_one("SELECT id, project_id FROM topics WHERE id = $1", input_data.topicId)
    if not topic or topic["project_id"] != input_data.projectId:
        raise PermanentJobError("Topic not found", code="NOT_FOUND")

    async with topic_lock(f"topic:{topic['id']}", exclusive=True):
        before = {row["id"] for row in await concepts_without_claims(topic["id"])}
        summary = await requote_concepts(topic["id"])
    logger.info("Re-quoted concepts for topic %s: %s", topic["id"], summary.as_result())

    async def requote_newly_orphaned() -> None:
        now = {row["id"] for row in await concepts_without_claims(topic["id"])}
        if now - before:
            await _start_requote_job(topic["id"], topic["project_id"], job.user_id)

    return JobOutcome(result=summary.as_result(), after=requote_newly_orphaned)


@router.post("/jobs/link-concepts")
@job_handler(
    job_type="link_concepts",
    label="Concept linking",
    default_error_code="CONCEPT_LINKING_FAILED",
    stage="generating",
    uses_llm=True,
)
async def link_concepts_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Link the concepts of one unit across its topics: confusable and encompasses edges."""
    input_data = parse_input(ConceptLinkingInput, payload.data)

    unit = await execute_one("SELECT id FROM units WHERE id = $1", input_data.unitId)
    if not unit:
        raise HTTPException(status_code=404, detail="Unit not found")

    async with topic_lock(f"unit:{unit['id']}", exclusive=True):
        written = await link_unit(unit["id"])
    logger.info("Linked concepts for unit %s: %d edges", unit["id"], written)

    async def relink():
        # A topic that finished its extraction while this job ran could not queue its own link.
        await dispatch_job(
            await plan_relink_job(
                job_id=job.id, unit_id=unit["id"], user_id=job.user_id, project_id=job.project_id
            )
        )

    return JobOutcome(result={"unit_id": unit["id"], "edges": written}, after=relink)


@router.post("/jobs/generate-review-items")
@job_handler(
    job_type="generate_review_items",
    label="Review item generation",
    default_error_code="REVIEW_ITEMS_FAILED",
    stage="generating",
    uses_llm=True,
)
async def generate_review_items_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """New items for the concepts of one topic that a review session lacks, appended to the topic's
    review bank. One job per topic; it holds the topic lock shared, so it runs beside the topic's content jobs."""
    input_data = parse_input(ReviewItemsInput, payload.data)

    topic = await execute_one("SELECT id FROM topics WHERE id = $1", input_data.topicId)
    if not topic:
        raise HTTPException(status_code=404, detail="Topic not found")

    async with topic_lock(f"topic:{topic['id']}", exclusive=False):
        result = await generate_review_items(
            topic["id"],
            [
                {"concept_ids": request.conceptIds, "mode": request.mode, "difficulty": request.difficulty}
                for request in input_data.requests
            ],
        )
    logger.info("Generated review items for topic %s: %s", topic["id"], result["total_items"])
    return JobOutcome(result=result, response={"totalItems": result["total_items"]})


@router.post("/jobs/gap-explainer")
@job_handler(
    job_type="gap_explainer",
    label="Gap explanation",
    default_error_code="GAP_EXPLAINER_FAILED",
    stage="generating",
    uses_llm=True,
)
async def gap_explainer_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Explain what one recall attempt missed, from the student's pages, and store it on the attempt.
    Jobs for the same attempt run one at a time."""
    input_data = parse_input(GapExplainerInput, payload.data)

    attempt = await execute_one(
        "SELECT topic_id FROM recall_attempts WHERE id = $1 AND user_id = $2", input_data.attemptId, job.user_id
    )
    if not attempt:
        raise PermanentJobError("Recall attempt not found", "ATTEMPT_NOT_FOUND")

    async with topic_lock(f"attempt:{input_data.attemptId}", exclusive=True):
        stored = await generate_gap_explainer(input_data.attemptId, job.user_id)
    logger.info("Gap explainer for attempt %s: %s gaps", input_data.attemptId, len(stored["gaps"]))
    return JobOutcome(result={"gaps": len(stored["gaps"]), "skipped": len(stored["skipped"])}, response={"gaps": len(stored["gaps"])})


@router.post("/jobs/generate-exam")
@job_handler(
    job_type="generate_exam",
    label="Exam generation",
    default_error_code="EXAM_GENERATION_FAILED",
    stage="generating",
    uses_llm=True,
)
async def generate_exam_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Generate a sample exam across multiple topics."""
    input_data = parse_input(ExamGenerationInput, payload.data)

    generator = ExamGenerator()
    result = await generator.generate_exam(
        project_id=input_data.projectId,
        topic_ids=input_data.topicIds,
        config=input_data.config,
    )

    exam_record = await execute_one(
        f"""
        INSERT INTO sample_exams
        (id, project_id, name, questions, duration_minutes, difficulty_level, topics_covered, created_at)
        VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, {UTC_NOW})
        RETURNING id
        """,
        input_data.projectId,
        # The student's own name for the exam when they gave one; else the dated name the frontend words by date and topics.
        (str(input_data.config.get('exam_name') or '').strip()[:80]) or f"Sample Exam - {result['generated_at'][:10]}",
        json.dumps(result['questions']),
        result['duration_minutes'],
        result['difficulty_level'],
        result['topics_covered'],
    )

    logger.info("Completed exam generation: %d questions", result["total_questions"])
    return JobOutcome(
        result={
            "exam_id": exam_record['id'],
            "total_questions": result['total_questions'],
            "topics_covered": result['topics_covered'],
            "skipped_topics": result.get('skipped_topics', []),
            "matched_past_exams": result['matched_past_exams'],
            "dropped_unsupported": result.get("dropped_unsupported", 0),
            "refilled": result.get("refilled", 0),
            "short_by": result.get("short_by", 0),
        },
        response={
            "examId": exam_record['id'],
            "totalQuestions": result['total_questions'],
        },
    )


@router.post("/jobs/grade-exam")
@job_handler(
    job_type="grade_exam",
    label="Exam grading",
    default_error_code="EXAM_GRADING_FAILED",
    stage="grading",
    uses_llm=True,
)
async def grade_exam_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Grade an exam submission. The task carries only the submission id."""
    submission_id = payload.data.get("submissionId")
    if not isinstance(submission_id, str) or not submission_id:
        raise PermanentJobError("Missing submissionId", "INVALID_INPUT")

    submission = await execute_one(
        """
        SELECT es.user_id, es.answers, se.questions, se.project_id
        FROM exam_submissions es
        JOIN sample_exams se ON se.id = es.sample_exam_id
        WHERE es.id = $1
          AND es.status = 'submitted'
        """,
        submission_id,
    )
    if not submission:
        # Missing, or an attempt still in progress: only submitted attempts are graded.
        raise PermanentJobError("Exam submission not found", "SUBMISSION_NOT_FOUND")

    questions = json_value(submission["questions"])
    answers = json_value(submission["answers"])
    if not isinstance(questions, list) or len(questions) == 0:
        raise PermanentJobError("The exam has no questions", "INVALID_INPUT")
    if not isinstance(answers, dict):
        raise PermanentJobError("The submission has no answers", "INVALID_INPUT")

    # An answer may carry how sure the student was ({answer, confidence}); the grader reads the answer alone.
    answers = {key: value.get("answer") if isinstance(value, dict) else value for key, value in answers.items()}

    grading_result = await ExamGrader().grade_submission(
        submission_id=submission_id,
        questions=questions,
        answers=answers,
    )

    signals = []
    for graded_question in grading_result.get("graded_questions", []):
        # A question left blank says nothing about the topic. Scoring it 0 would mark a topic the student never
        # studied as "Learning" and schedule a review of it.
        student_answer = graded_question.get("student_answer")
        if student_answer is None or (isinstance(student_answer, str) and not student_answer.strip()):
            continue
        topic_id = None
        question_index = graded_question.get("question_index")
        if isinstance(question_index, int) and 0 <= question_index < len(questions):
            question_payload = questions[question_index]
            if isinstance(question_payload, dict):
                topic_id = question_payload.get("topic_id")

        points_possible = graded_question.get("points_possible", 0) or 0
        points_earned = graded_question.get("points_earned", 0) or 0
        score = 0.0
        if points_possible and isinstance(points_possible, (int, float)):
            score = float(points_earned) / float(points_possible)

        signals.append((
            submission["user_id"],
            submission["project_id"],
            topic_id,
            score,
            json.dumps({
                "submission_id": submission_id,
                "question_index": question_index,
                "points_possible": points_possible,
                "points_earned": points_earned,
            }),
        ))

    async def store_grading(conn):
        await conn.execute(
            f"""
            UPDATE exam_submissions
            SET ai_grading = $1,
                ai_feedback = $2,
                graded_at = {UTC_NOW},
                review_applied_at = NULL
            WHERE id = $3
            """,
            json.dumps(grading_result),
            json.dumps(
                {
                    "overall_score": grading_result["overall_score"],
                    "earned_points": grading_result["earned_points"],
                    "total_points": grading_result["total_points"],
                }
            ),
            submission_id,
        )
        # A regrade replaces the submission's earlier signals instead of adding to them.
        await conn.execute(
            """
            DELETE FROM learning_signals
            WHERE user_id = $1 AND source = 'exam' AND metadata->>'submission_id' = $2
            """,
            submission["user_id"],
            submission_id,
        )
        # An exam keeps the ids of topics that were deleted or merged since: such a signal has no topic.
        await conn.executemany(
            f"""
            INSERT INTO learning_signals
            (id, user_id, project_id, topic_id, source, score, metadata, created_at)
            VALUES (gen_random_uuid()::text, $1, $2, (SELECT id FROM topics WHERE id = $3 FOR KEY SHARE), 'exam', $4, $5, {UTC_NOW})
            """,
            signals,
        )

    await execute_in_transaction(store_grading)

    logger.info("Completed exam grading")
    return JobOutcome(
        result={
            "submission_id": submission_id,
            "overall_score": grading_result["overall_score"],
            "earned_points": grading_result["earned_points"],
            "total_points": grading_result["total_points"],
        },
        response={"overallScore": grading_result["overall_score"]},
    )


@router.post("/jobs/grade-quiz")
@job_handler(
    job_type="grade_quiz",
    label="Quiz grading",
    default_error_code="QUIZ_GRADING_FAILED",
    stage="grading",
    uses_llm=True,
)
async def grade_quiz_job(payload: JobPayload, job: JobContext) -> JobOutcome:
    """Grade a topic quiz that was submitted while the AI could not run.

    The submission holds the answers and the questions as they were answered. The grading is
    stored on it; the web app turns it into the student's attempt and applies it to mastery and
    the review schedule (once), so a score is never applied before it is complete.
    """
    submission_id = payload.data.get("submissionId")
    if not isinstance(submission_id, str) or not submission_id:
        raise PermanentJobError("Missing submissionId", "INVALID_INPUT")

    submission = await execute_one(
        "SELECT status, answers, questions FROM quiz_submissions WHERE id = $1 AND user_id = $2",
        submission_id,
        job.user_id,
    )
    if not submission:
        # Deleted with the account or the topic while it waited.
        raise PermanentJobError("Quiz submission not found", "QUIZ_SUBMISSION_NOT_FOUND")
    if submission["status"] == "graded":
        # A second delivery of work that is done (a retry and the reaper both fired): nothing to do.
        return JobOutcome(result={"submission_id": submission_id, "already_graded": True})

    # The stored snapshot goes through the same model the immediate path (POST /grade/quiz) uses, so
    # a malformed question or answer is refused or normalised the same way in both.
    try:
        request = GradeQuizBody.model_validate({
            "questions": json_value(submission["questions"]),
            "answers": json_value(submission["answers"]),
        })
    except ValidationError as exc:
        raise PermanentJobError("The stored quiz is not valid", "INVALID_INPUT") from exc
    questions = [question.model_dump() for question in request.questions]
    answers = request.plain_answers()

    grading_result = await ExamGrader().grade_submission(
        submission_id=submission_id,
        questions=questions,
        answers=answers,
        thinking=request.thinking(),
    )
    if any(question.get("needs_review") for question in grading_result["graded_questions"]):
        # The model answered, but not usefully: a score with a 0 in it must not be stored. Failing
        # lets the job retry; after its attempts the student can grade it again.
        raise RuntimeError("A short answer could not be graded")

    stored = await execute_one(
        f"""
        UPDATE quiz_submissions
        SET ai_grading = $1, status = 'graded', graded_at = {UTC_NOW}
        WHERE id = $2 AND status = 'pending'
        RETURNING id
        """,
        json.dumps(grading_result),
        submission_id,
    )
    logger.info("Completed quiz grading: %s%%%s", grading_result["overall_score"], "" if stored else " (already stored)")
    return JobOutcome(
        result={
            "submission_id": submission_id,
            "overall_score": grading_result["overall_score"],
            "earned_points": grading_result["earned_points"],
            "total_points": grading_result["total_points"],
        },
        response={"overallScore": grading_result["overall_score"]},
    )
