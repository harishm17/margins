"""Reading uploads, validating them, and the validate/chunk job handlers.

Storage is a temp folder; the job handlers run against the test Postgres (see conftest.py).
"""
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.routes import jobs
from app.config import settings
from app.db import schema_version
from app.models.jobs import JobPayload
from app.services import file_deletions, job_reaper
from app.services.document_processor.storage import StorageError, local_copy
from app.services.document_processor.validator import material_role, validate_material
from app.services.llm import LLMFactory
from app.services.llm.base import LLMError
from app.services.llm.schemas import MaterialCheck
from tests.db_helpers import get_job, new_id, seed_job, seed_material, seed_project, seed_topic, seed_user
from tests.document_fixtures import PdfBuilder, sentences


@pytest.fixture(autouse=True)
def local_uploads(monkeypatch, tmp_path):
    """Production settings, no bucket, uploads under tmp_path (the case that used to break)."""
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(settings, "ENABLE_PROCESSING", True)
    monkeypatch.setattr(settings, "LOCAL_UPLOADS_DIR", str(uploads))
    monkeypatch.setattr(settings, "AUTO_EXTRACT_TOPICS_ON_CHUNK", False)
    return uploads


@pytest.fixture(autouse=True)
def accepting_llm(monkeypatch):
    class Provider:
        async def generate_structured(self, *args, **kwargs):
            return MaterialCheck(is_valid=True, notes="Looks like lecture notes.")

    monkeypatch.setattr(LLMFactory, "get_provider", classmethod(lambda cls: Provider()))


def put_upload(uploads: Path, name: str, builder: PdfBuilder) -> str:
    """Save a PDF where the frontend would, and return the local:// path it records."""
    target = uploads / "user" / "project" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    builder.save(target)
    return f"local://user/project/{name}"


def text_pdf(pages: int = 3) -> PdfBuilder:
    pdf = PdfBuilder()
    for index in range(pages):
        if index:
            pdf.new_page()
        pdf.heading(f"Section {index + 1} Overview", 16)
        for sentence in sentences(4, f"Page{index + 1}"):
            pdf.paragraph(sentence)
    return pdf


class TestStorage:
    async def test_local_path_is_read_from_the_local_uploads_folder(self, local_uploads):
        stored = put_upload(local_uploads, "a.pdf", text_pdf(1))

        async with local_copy(stored) as path:
            assert Path(path).is_file()
            assert Path(path) == (local_uploads / "user/project/a.pdf").resolve()
        # A local upload is read in place and must survive the context manager.
        assert Path(path).is_file()

    @pytest.mark.parametrize("stored", ["local://../secret.pdf"])
    async def test_path_cannot_leave_the_uploads_folder(self, tmp_path, local_uploads, stored):
        (tmp_path / "secret.pdf").write_bytes(b"x")

        with pytest.raises(StorageError):
            async with local_copy(stored):
                pass

@pytest.fixture
def s3_bucket(monkeypatch):
    """A mocked S3 bucket the storage module talks to through boto3."""
    import boto3
    from moto import mock_aws

    monkeypatch.setattr(settings, "S3_ENDPOINT", "")
    monkeypatch.setattr(settings, "S3_REGION", "us-east-1")
    monkeypatch.setattr(settings, "S3_ACCESS_KEY_ID", "test")
    monkeypatch.setattr(settings, "S3_SECRET_ACCESS_KEY", "test")
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket="materials")
        yield client


class TestS3Storage:
    async def test_object_is_downloaded_and_the_copy_removed_afterwards(self, s3_bucket, tmp_path):
        source = tmp_path / "notes.pdf"
        text_pdf(2).save(source)
        s3_bucket.upload_file(str(source), "materials", "user/project/materials/m1/notes.pdf")

        async with local_copy("s3://materials/user/project/materials/m1/notes.pdf") as path:
            assert path.endswith(".pdf")
            assert Path(path).read_bytes() == source.read_bytes()
        assert not Path(path).exists()
        assert not Path(path).parent.exists()

class TestValidation:
    async def test_local_pdf_validates_in_production(self, local_uploads):
        gcs_path = put_upload(local_uploads, "ok.pdf", text_pdf())

        result = await validate_material("m1", gcs_path, "ok.pdf", "lecture_notes")

        assert result.status == "valid"
        assert result.page_count == 3 and result.image_pages == 0
        assert "Looks like lecture notes." in result.notes

    async def test_scanned_pdf_is_accepted(self, local_uploads):
        pdf = PdfBuilder().image_page()
        for _ in range(3):
            pdf.new_page().image_page()
        gcs_path = put_upload(local_uploads, "scan.pdf", pdf)

        result = await validate_material("m1", gcs_path, "scan.pdf", "lecture_notes")

        assert result.status == "valid" and result.page_count == 4 and result.image_pages == 4
        assert "read from their images" in result.notes

    async def test_a_scan_over_the_page_cap_is_refused(self, local_uploads, monkeypatch):
        monkeypatch.setattr(settings, "VISION_MAX_SCAN_PAGES", 2)
        pdf = PdfBuilder().image_page()
        for _ in range(2):
            pdf.new_page().image_page()
        gcs_path = put_upload(local_uploads, "scan.pdf", pdf)

        result = await validate_material("m1", gcs_path, "scan.pdf", "lecture_notes")

        assert result.status == "invalid"
        assert "reads at most 2 pages from images" in result.notes

@pytest.fixture
def dispatched(monkeypatch):
    """Job dispatches the handlers ask for (nothing is sent anywhere)."""
    sent = []

    async def enqueue(job_id, *args):
        sent.append((job_id, *args))

    monkeypatch.setattr(jobs, "enqueue_chunking_job", enqueue)
    monkeypatch.setattr(jobs, "enqueue_topic_extraction_job", enqueue)
    return sent


class Setup:
    """A user, project, material and the job that works on it."""

    def __init__(self, pool):
        self.pool = pool

    @classmethod
    async def create(cls, pool, job_type, gcs_path, filename="doc.pdf", status="pending"):
        self = cls(pool)
        self.user_id = await seed_user(pool)
        self.project_id = await seed_project(pool, self.user_id)
        self.material_id = await seed_material(pool, self.project_id, gcs_path, filename, status)
        self.job_id = await seed_job(
            pool, self.user_id, job_type, project_id=self.project_id,
            input_data={"materialId": self.material_id},
        )
        return self

    @property
    def payload(self) -> JobPayload:
        return JobPayload(jobId=self.job_id, jobType="", data={"materialId": self.material_id})

    async def job(self):
        return await get_job(self.pool, self.job_id)

    async def material(self):
        return await self.pool.fetchrow("SELECT * FROM materials WHERE id = $1", self.material_id)


class TestValidateJob:
    async def test_storage_error_fails_the_job_as_retryable_and_leaves_the_material(self, db):
        s = await Setup.create(db, "validate_material", "gs://b/u/p/gone.pdf", "gone.pdf")

        with pytest.raises(HTTPException) as raised:
            await jobs.validate_material_job(s.payload)

        assert raised.value.status_code == 500
        job = await s.job()
        # Back in pending for the dispatcher's retry.
        assert (job["status"], job["error_code"], job["retryable"]) == (
            "pending", "STORAGE_UNAVAILABLE", True,
        )
        assert (await s.material())["validation_status"] == "pending"

    async def test_corrupt_file_marks_the_material_invalid_and_starts_no_chunking(
        self, db, local_uploads, dispatched
    ):
        target = local_uploads / "u" / "p" / "bad.pdf"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"junk")
        s = await Setup.create(db, "validate_material", "gs://b/u/p/bad.pdf", "bad.pdf")

        result = await jobs.validate_material_job(s.payload)

        assert result["status"] == "success"
        material = await s.material()
        assert material["validation_status"] == "invalid"
        assert material["validation_notes"] == "This file could not be read. It may be corrupt."
        assert (await s.job())["status"] == "completed"
        assert dispatched == []

    async def test_file_over_a_parse_limit_is_invalid_with_a_fixed_note(
        self, db, local_uploads, dispatched, monkeypatch
    ):
        monkeypatch.setattr(settings, "PARSE_MAX_PDF_PAGES", 2)
        gcs_path = put_upload(local_uploads, "long.pdf", text_pdf(3))
        s = await Setup.create(db, "validate_material", gcs_path, "long.pdf")

        await jobs.validate_material_job(s.payload)

        material = await s.material()
        assert material["validation_status"] == "invalid"
        assert material["validation_notes"] == (
            "This file has more pages than Margins can read (limit 2)."
        )
        assert dispatched == []

    async def test_valid_file_completes_and_starts_one_chunking_job(
        self, db, local_uploads, dispatched
    ):
        gcs_path = put_upload(local_uploads, "ok.pdf", text_pdf(3))
        s = await Setup.create(db, "validate_material", gcs_path, "ok.pdf")

        await jobs.validate_material_job(s.payload)

        assert (await s.material())["validation_status"] == "valid"
        chunk_jobs = await db.fetch("SELECT * FROM processing_jobs WHERE job_type = 'chunk_material'")
        assert len(chunk_jobs) == 1
        assert chunk_jobs[0]["status"] == "pending"
        assert chunk_jobs[0]["project_id"] == s.project_id
        assert chunk_jobs[0]["target_key"] == f"chunk:{s.material_id}"
        assert [d[0] for d in dispatched] == [chunk_jobs[0]["id"]]


class TestMaterialRole:
    """A material's role (content, syllabus, exam, other) comes from the category the student
    chose for a syllabus or past exam, otherwise from what the validator says the file is."""

    @pytest.mark.parametrize(
        "category, kind, role",
        [
            ("lecture_notes", "syllabus", "syllabus"),
            ("lecture_notes", "nonsense", "content"),
            ("sample_exams", "syllabus", "exam"),
            ("syllabus", "exam", "syllabus"),
        ],
    )
    def test_the_rule(self, category, kind, role):
        assert material_role(category, kind) == role

    async def validate(self, db, local_uploads, monkeypatch, category, kind):
        class Provider:
            async def generate_structured(self, messages, schema, **kwargs):
                self.prompt = messages[0].content
                return MaterialCheck(is_valid=True, notes="ok", kind=kind)

        provider = Provider()
        monkeypatch.setattr(LLMFactory, "get_provider", classmethod(lambda cls: provider))
        gcs_path = put_upload(local_uploads, "ok.pdf", text_pdf(3))
        s = await Setup.create(db, "validate_material", gcs_path, "ok.pdf")
        await db.execute("UPDATE materials SET category = $2 WHERE id = $1", s.material_id, category)
        await jobs.validate_material_job(s.payload)
        return await s.material(), provider

    async def test_the_validators_kind_sets_the_role(self, db, local_uploads, monkeypatch, dispatched):
        material, provider = await self.validate(db, local_uploads, monkeypatch, "lecture_notes", "syllabus")
        assert material["role"] == "syllabus" and material["validation_status"] == "valid"

    async def test_a_role_the_student_chose_while_the_file_was_checked_is_kept(self, db, local_uploads, monkeypatch, dispatched):
        class StudentIsFaster:
            async def generate_structured(self, messages, schema, **kwargs):
                await db.execute("UPDATE materials SET role = 'exam'")
                return MaterialCheck(is_valid=True, notes="ok", kind="syllabus")

        monkeypatch.setattr(LLMFactory, "get_provider", classmethod(lambda cls: StudentIsFaster()))
        gcs_path = put_upload(local_uploads, "ok.pdf", text_pdf(3))
        s = await Setup.create(db, "validate_material", gcs_path, "ok.pdf")

        await jobs.validate_material_job(s.payload)

        material = await s.material()
        assert material["role"] == "exam" and material["validation_status"] == "valid"

    async def test_without_a_model_the_role_is_content(self, db, local_uploads, monkeypatch, dispatched):
        class Down:
            async def generate_structured(self, *args, **kwargs):
                raise LLMError("no key")

        monkeypatch.setattr(LLMFactory, "get_provider", classmethod(lambda cls: Down()))
        gcs_path = put_upload(local_uploads, "ok.pdf", text_pdf(3))
        s = await Setup.create(db, "validate_material", gcs_path, "ok.pdf")

        await jobs.validate_material_job(s.payload)

        assert (await s.material())["role"] == "content"


class TestChunkJob:
    @staticmethod
    def fake_embeddings(monkeypatch):
        async def embed(texts):
            return [[0.5] * 384 for _ in texts]

        monkeypatch.setattr(jobs, "generate_embeddings", embed)

    @pytest.fixture
    async def setup(self, db, local_uploads, monkeypatch):
        gcs_path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        self.fake_embeddings(monkeypatch)
        return await Setup.create(db, "chunk_material", gcs_path, "doc.pdf", status="valid")

    async def test_headings_are_embedded_with_the_text_but_not_stored_in_it(self, setup, db, monkeypatch):
        embedded: list[str] = []

        async def embed(texts):
            embedded.extend(texts)
            return [[0.5] * 384 for _ in texts]

        monkeypatch.setattr(jobs, "generate_embeddings", embed)

        await jobs.chunk_material_job(setup.payload)

        rows = await db.fetch(
            "SELECT chunk_text, section_hierarchy FROM material_chunks WHERE material_id = $1 "
            "ORDER BY chunk_index",
            setup.material_id,
        )
        headed = [r for r in rows if r["section_hierarchy"]]
        assert headed, "the fixture PDF has headings"
        assert len(embedded) == len(rows)
        for row, text in zip(rows, embedded):
            assert text.endswith(row["chunk_text"])
            if row["section_hierarchy"]:
                assert text.startswith(row["section_hierarchy"] + "\n\n")
                assert not row["chunk_text"].startswith(row["section_hierarchy"] + "\n\n")

    async def test_chunks_are_stored_in_order_with_their_vectors(self, setup, db):
        result = await jobs.chunk_material_job(setup.payload)

        assert result["status"] == "success"
        rows = await db.fetch(
            "SELECT chunk_index, page_start, chunk_embedding::text AS vec FROM material_chunks "
            "WHERE material_id = $1 ORDER BY chunk_index",
            setup.material_id,
        )
        assert len(rows) >= 3
        assert [r["chunk_index"] for r in rows] == list(range(len(rows)))
        assert rows[0]["page_start"] == 1
        assert rows[0]["vec"].startswith("[0.5,")
        job = await setup.job()
        assert job["status"] == "completed"
        assert json.loads(job["result_data"])["chunks_created"] == len(rows)

    async def test_embedding_failure_fails_the_job_and_stores_nothing(self, setup, db, monkeypatch):
        async def broken(texts):
            raise RuntimeError("embedding model failed to load")

        monkeypatch.setattr(jobs, "generate_embeddings", broken)

        with pytest.raises(HTTPException) as raised:
            await jobs.chunk_material_job(setup.payload)

        assert raised.value.status_code == 500
        assert await db.fetchval("SELECT count(*) FROM material_chunks") == 0
        job = await setup.job()
        assert (job["status"], job["retryable"]) == ("pending", True)

    @pytest.mark.parametrize("outcome", ["read", "read by an older instance", "no text", "failed"])
    async def test_a_replaced_file_goes_when_the_new_one_is_read_and_stays_when_it_is_not(
        self, setup, db, local_uploads, monkeypatch, outcome
    ):
        """The page deleted the old copy as soon as the new one had arrived, so a replacement that could not be read left
        the student with no working copy. During a deploy an instance from before replaces_ids can read the new file: the
        reaper then removes the old copies (reviews of PR 133)."""
        old, second = [
            await seed_material(db, setup.project_id, f"local://u/{setup.project_id}/{name}.pdf", "doc.pdf", "valid") for name in ("old", "second")
        ]
        other_course = await seed_project(db, setup.user_id)
        elsewhere = await seed_material(db, other_course, "local://u/q/x.pdf", "doc.pdf", "valid")
        await db.execute("UPDATE materials SET replaces_ids = $2 WHERE id = $1", setup.material_id, [old, second, elsewhere, new_id()])
        # A topic taught from the old copy and from a file that stays, with one idea quoted from the old copy only.
        kept = await seed_material(db, setup.project_id, f"local://u/{setup.project_id}/kept.pdf", "kept.pdf", "valid")
        topic, concept, claim = await seed_topic(db, setup.project_id), new_id(), new_id()
        await db.execute("UPDATE topics SET source_material_ids = $2 WHERE id = $1", topic, [kept, old])
        await db.execute(
            "INSERT INTO topic_sources (id, topic_id, material_id, chunk_index_start, chunk_index_end, role) VALUES ($1, $2, $3, 0, 1, 'primary')",
            new_id(), topic, kept,
        )
        await db.execute(
            "INSERT INTO concepts (id, project_id, topic_id, name, summary, kind, order_index, status, origin) "
            "VALUES ($1, $2, $3, 'Mean', 's', 'concept', 0, 'active', 'llm')",
            concept, setup.project_id, topic,
        )
        await db.execute(
            "INSERT INTO concept_claims (id, concept_id, text, quote, material_id, chunk_id, order_index) VALUES ($1, $2, 'c', 'q', $3, 'x', 0)",
            claim, concept, old,
        )
        requoted = []

        async def dispatch(job):
            requoted.append(job.data["topicId"])

        monkeypatch.setattr(jobs, "dispatch_job", dispatch)

        read = outcome.startswith("read")
        if read:
            if outcome != "read":

                async def ignores_replaces(conn, material_id):
                    return []

                monkeypatch.setattr(jobs, "remove_replaced_files", ignores_replaces)
            await jobs.chunk_material_job(setup.payload)
        else:
            if outcome == "no text":
                put_upload(local_uploads, "doc.pdf", PdfBuilder())
            else:

                async def broken(texts):
                    raise RuntimeError("embedding model failed to load")

                monkeypatch.setattr(jobs, "generate_embeddings", broken)
            with pytest.raises(HTTPException):
                await jobs.chunk_material_job(setup.payload)

        # The reaper starts before the web app's deploy has added replaces_ids; until then it must not touch the table (it
        # wrote a failure to the ops log every minute).
        await db.execute("UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name >= $1", schema_version.REQUIRED_MIGRATION)
        schema_version.forget()
        try:
            assert await job_reaper.finish_replacements() == 0
        finally:
            await db.execute("UPDATE _prisma_migrations SET finished_at = now() WHERE migration_name >= $1", schema_version.REQUIRED_MIGRATION)
        assert await job_reaper.finish_replacements() == (2 if outcome == "read by an older instance" else 0)
        left = {row["id"] for row in await db.fetch("SELECT id FROM materials")}
        queued = {row["path"] for row in await db.fetch("DELETE FROM pending_file_deletions WHERE path LIKE $1 RETURNING path", f"local://u/{setup.project_id}/%")}
        sources = await db.fetchval("SELECT source_material_ids FROM topics WHERE id = $1", topic)
        if read:
            assert left == {setup.material_id, kept, elsewhere}
            assert queued == {f"local://u/{setup.project_id}/{name}.pdf" for name in ("old", "second")}
            assert sources == [kept]
            assert requoted == [topic]
            # Emptied, so the sweep does not look at every file ever replaced, once a minute, for good.
            assert await db.fetchval("SELECT replaces_ids FROM materials WHERE id = $1", setup.material_id) == []
        else:
            assert left == {setup.material_id, old, second, kept, elsewhere}
            assert (queued, sources, requoted) == (set(), [kept, old], [])

    @pytest.mark.parametrize(
        "builder,code",
        [
            # One blank page: no page went to the image reader, so "check the pages are in focus" would be wrong
            # (found in review, 2026-12-03).
            (PdfBuilder(), "NO_CONTENT"),
            # A scan whose image reads hold nothing: the image wording, with its advice on focus and orientation.
            (PdfBuilder().image_page(), "NO_CONTENT_IMAGES"),
        ],
        ids=["blank", "scan-read-empty"],
    )
    async def test_a_file_with_nothing_to_read_names_whether_its_images_were_read(
        self, db, local_uploads, monkeypatch, builder, code
    ):
        gcs_path = put_upload(local_uploads, "empty.pdf", builder)
        self.fake_embeddings(monkeypatch)

        async def reads_nothing(extracted, **_):  # the image reader ran and found no text on any page
            return SimpleNamespace(read=0, kept_text=0, not_read=[])

        monkeypatch.setattr(jobs, "read_pages", reads_nothing)
        s = await Setup.create(db, "chunk_material", gcs_path, "empty.pdf", status="valid")

        with pytest.raises(HTTPException) as raised:
            await jobs.chunk_material_job(s.payload)

        assert raised.value.status_code == 400
        assert (await s.material())["validation_status"] == "invalid"
        job = await s.job()
        assert (job["error_code"], job["retryable"]) == (code, False)

    @pytest.mark.parametrize(
        "limit,value,note",
        [
            ("PARSE_MAX_PDF_PAGES", 2, "This file has more pages than Margins can read (limit 2)."),
            ("PARSE_MAX_CHUNKS", 1, "This file has more text than Margins can read."),
        ],
    )
    async def test_refused_or_unreadable_file_is_invalid_and_never_retried(
        self, db, local_uploads, monkeypatch, limit, value, note
    ):
        monkeypatch.setattr(settings, limit, value)
        gcs_path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        self.fake_embeddings(monkeypatch)
        s = await Setup.create(db, "chunk_material", gcs_path, "doc.pdf", status="valid")

        with pytest.raises(HTTPException) as raised:
            await jobs.chunk_material_job(s.payload)

        assert raised.value.status_code == 400
        assert await db.fetchval("SELECT count(*) FROM material_chunks") == 0
        material = await s.material()
        assert (material["validation_status"], material["validation_notes"]) == ("invalid", note)
        job = await s.job()
        assert (job["status"], job["retryable"]) == ("failed", False)

    async def test_unreadable_file_is_invalid_and_never_retried(self, db, local_uploads, monkeypatch):
        bad = local_uploads / "user" / "project" / "bad.pdf"
        bad.parent.mkdir(parents=True, exist_ok=True)
        bad.write_bytes(b"junk")
        self.fake_embeddings(monkeypatch)
        s = await Setup.create(db, "chunk_material", "local://user/project/bad.pdf", "bad.pdf", status="valid")

        with pytest.raises(HTTPException) as raised:
            await jobs.chunk_material_job(s.payload)

        assert raised.value.status_code == 400
        material = await s.material()
        assert material["validation_status"] == "invalid"
        assert material["validation_notes"] == "This file could not be read. It may be corrupt."
        assert (await s.job())["retryable"] is False

    async def test_many_chunks_are_embedded_and_stored_in_batches(self, db, local_uploads, monkeypatch):
        gcs_path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        sizes: list[int] = []

        async def embed(texts):
            sizes.append(len(texts))
            return [[0.5] * 384 for _ in texts]

        monkeypatch.setattr(jobs, "generate_embeddings", embed)
        monkeypatch.setattr(jobs, "EMBED_BATCH_SIZE", 2)
        monkeypatch.setattr(jobs, "INSERT_BATCH_SIZE", 2)
        s = await Setup.create(db, "chunk_material", gcs_path, "doc.pdf", status="valid")

        await jobs.chunk_material_job(s.payload)

        stored = await db.fetchval("SELECT count(*) FROM material_chunks")
        assert stored == sum(sizes) and max(sizes) == 2 and stored > 2


class TestAutoTopicExtraction:
    @pytest.fixture(autouse=True)
    def auto_extract(self, monkeypatch, db, local_uploads):
        monkeypatch.setattr(settings, "AUTO_EXTRACT_TOPICS_ON_CHUNK", True)
        monkeypatch.setattr(settings, "LLM_PROVIDER", "mock")

        async def embed(texts):
            return [[0.5] * 384 for _ in texts]

        monkeypatch.setattr(jobs, "generate_embeddings", embed)

    @staticmethod
    async def extraction_jobs(db):
        return await db.fetch("SELECT * FROM processing_jobs WHERE job_type = 'extract_topics'")

    @pytest.mark.parametrize("other", ["uploading", "pending", "deleted"])
    async def test_extraction_waits_for_other_files_then_the_reaper_plans_once_they_settle(
        self, db, local_uploads, dispatched, other
    ):
        """A file still uploading held no row, so the course was planned without it and planned again when it landed,
        replacing the list the student was checking. And when the last file waited for ended any way but being read
        (an upload that never finished, a file found not to be course material), nothing started the plan."""
        path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        a = await Setup.create(db, "chunk_material", path, "doc.pdf", status="valid")
        # An upload row of an older version held the bare key until its file landed; the file may be on disk.
        bare_key = "u/p/materials/b/b.pdf"
        (local_uploads / "u/p/materials/b").mkdir(parents=True)
        (local_uploads / bare_key).write_bytes(b"%PDF-1.4")
        b_material = await seed_material(db, a.project_id, bare_key, "b.pdf", "pending" if other == "deleted" else other)

        await jobs.chunk_material_job(a.payload)
        # Days pass: the course is old by the time the blocking file goes (the sweep windows on what changed lately).
        old = "(now() AT TIME ZONE 'UTC') - interval '3 days'"
        await db.execute(f"UPDATE projects SET files_changed_at = {old}")
        await db.execute(f"UPDATE materials SET uploaded_at = {old}, validated_at = {old} WHERE validation_status <> 'uploading'")
        await db.execute(f"UPDATE processing_jobs SET completed_at = {old}")
        assert await self.extraction_jobs(db) == []
        assert await job_reaper.remove_stale_uploads() == 0
        assert await job_reaper.plan_settled_courses() == 0

        if other == "uploading":
            # The web process stopped mid-upload: the reaper removes the row and queues what it may have stored.
            await db.execute("UPDATE materials SET uploaded_at = (now() AT TIME ZONE 'UTC') - interval '2 hours' WHERE id = $1", b_material)
            assert await job_reaper.remove_stale_uploads() == 1
            assert await db.fetchval("SELECT path FROM pending_file_deletions") == bare_key
            # The queue really removes it (a bare key used to fail for ever: "Not a stored path").
            assert await file_deletions.drain_pending_deletions() == {"done": 1, "failed": 0}
            assert not (local_uploads / bare_key).exists()
        elif other == "deleted":
            # A validation that kept failing left the file pending; the student deletes it. No job ends and no timestamp
            # is left on the course by the delete itself.
            await db.execute("DELETE FROM materials WHERE id = $1", b_material)
        else:
            await db.execute("UPDATE materials SET validation_status = 'invalid' WHERE id = $1", b_material)
        assert await job_reaper.plan_settled_courses() == 1

        (extraction,) = await self.extraction_jobs(db)
        assert extraction["target_key"] == f"extract:{a.project_id}"
        assert dispatched == [(extraction["id"], a.project_id)]
        # A course planned once is left to the student.
        assert await job_reaper.plan_settled_courses() == 0

    async def test_the_sweep_leaves_old_courses_with_no_plan_alone(self, db, local_uploads, dispatched):
        """The first run after a deploy must not plan (and pay for) every old course that never had a plan."""
        path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        a = await Setup.create(db, "chunk_material", path, "doc.pdf", status="valid")
        await jobs.chunk_material_job(a.payload)
        await db.execute("DELETE FROM processing_jobs WHERE job_type = 'extract_topics'")
        old = "(now() AT TIME ZONE 'UTC') - interval '2 days'"
        await db.execute(f"UPDATE projects SET files_changed_at = {old}")
        await db.execute(f"UPDATE processing_jobs SET completed_at = {old}")
        assert await job_reaper.plan_settled_courses() == 0
        await db.execute("UPDATE processing_jobs SET completed_at = now() AT TIME ZONE 'UTC'")
        assert await job_reaper.plan_settled_courses() == 1

    async def test_a_course_that_fails_to_start_does_not_hold_back_the_courses_after_it(
        self, db, local_uploads, dispatched, monkeypatch
    ):
        """The sweep runs every minute over the same first courses: one that always threw stopped it for the rest."""
        path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        courses = []
        for _ in range(2):
            c = await Setup.create(db, "chunk_material", path, "doc.pdf", status="valid")
            await jobs.chunk_material_job(c.payload)
            courses.append(c)
        await db.execute("DELETE FROM processing_jobs WHERE job_type = 'extract_topics'")
        dispatched.clear()
        real = jobs._start_topic_extraction
        failing = {courses[0].project_id, courses[1].project_id}

        async def start(project_id, user_id):
            if project_id == min(failing):
                raise RuntimeError("cannot start")
            return await real(project_id, user_id)

        monkeypatch.setattr(jobs, "_start_topic_extraction", start)

        assert await job_reaper.plan_settled_courses() == 1
        assert len(await self.extraction_jobs(db)) == 1

    async def test_a_file_with_nothing_to_plan_from_does_not_plan_the_course_again(self, db, local_uploads, dispatched):
        """Production walk, 2026-12-03: a past exam read after the plan made the whole topic list again while the
        student was checking the first one. A new lecture still plans again."""
        path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        a = await Setup.create(db, "chunk_material", path, "doc.pdf", status="valid")
        await jobs.chunk_material_job(a.payload)
        (plan,) = await self.extraction_jobs(db)
        await db.execute(
            "UPDATE processing_jobs SET status = 'completed', completed_at = now(), result_data = $2::jsonb WHERE id = $1",
            plan["id"], json.dumps({"inputs": await jobs.plan_inputs_key(a.project_id)}),
        )

        async def read(filename: str, role: str) -> None:
            material = await seed_material(db, a.project_id, path, filename, "valid", role=role)
            job = await seed_job(db, a.user_id, "chunk_material", project_id=a.project_id, input_data={"materialId": material})
            await jobs.chunk_material_job(JobPayload(jobId=job, jobType="", data={"materialId": material}))

        await read("quiz-1.pdf", "exam")
        assert len(await self.extraction_jobs(db)) == 1

        await read("lecture-2.pdf", "content")
        assert len(await self.extraction_jobs(db)) == 2

    async def test_simultaneous_starts_create_a_single_extraction_job(
        self, db, local_uploads, dispatched
    ):
        path = put_upload(local_uploads, "doc.pdf", text_pdf(3))
        a = await Setup.create(db, "chunk_material", path, "doc.pdf", status="valid")
        await jobs.chunk_material_job(a.payload)
        await db.execute("DELETE FROM processing_jobs WHERE job_type = 'extract_topics'")
        dispatched.clear()

        await asyncio.gather(
            *[jobs._start_topic_extraction(a.project_id, a.user_id) for _ in range(5)]
        )

        assert len(await self.extraction_jobs(db)) == 1
        assert len(dispatched) == 1
