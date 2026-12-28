"""Stage 1A: prompt caching, rate limits, concurrency limits and the generation chain."""
import asyncio
import json
from types import SimpleNamespace

import anthropic
import httpx2
import pytest
from fastapi import HTTPException

from app.api.routes import jobs
from app.config import settings
from app.models.jobs import JobPayload
from app.services import generation_chain
from app.services.dispatch import retry_delay_seconds
from app.services.content_generator.context import NoSourceMaterialError, content_messages
from app.services.llm.anthropic_provider import AnthropicProvider, _translate_api_error
from app.services.llm.base import LLMMessage, LLMRateLimitError
from app.services.llm.factory import LLMFactory
from app.services.llm.limiter import call_limit
from app.services.llm.mock_provider import MockProvider
from app.services.llm.schemas import SolvedExampleSet
from tests.db_helpers import get_job, new_id, seed_job, seed_project, seed_topic, seed_usage, seed_user

CHUNKS = [
    {"chunk_text": "Bayes' rule updates a prior.", "section_hierarchy": "Ch 1", "page_start": 1,
     "page_end": 1, "filename": "notes.pdf", "category": "lecture_notes"},
]


# ---- prompt caching ---------------------------------------------------------------------------


def _request_for(messages):
    """The request the Anthropic provider would send for these messages."""
    provider = AnthropicProvider(api_key="test-key")
    sent = {}

    async def create(**params):
        sent.update(params)
        return SimpleNamespace(
            model="claude-opus-5-5", stop_reason="end_turn", stop_details=None,
            content=[SimpleNamespace(type="text", text='{"examples": []}')],
            usage=SimpleNamespace(input_tokens=1, output_tokens=1, cache_read_input_tokens=0,
                                  cache_creation_input_tokens=0),
        )

    provider.client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create)))
    asyncio.run(provider.generate_text(messages, purpose="section_notes"))
    return sent


class TestPromptCaching:

    def test_a_regeneration_caches_the_excerpt_block_only(self):
        params = _request_for(content_messages("Bayes", "desc", CHUNKS, "more", cache_excerpts=True))
        marked = [
            block for message in params["messages"] for block in message["content"]
            if "cache_control" in block
        ]
        assert len(marked) == 1 and "Topic: Bayes" in marked[0]["text"]
        assert "cache_control" not in json.dumps(params["system"])
        # The task instructions come after the breakpoint, so they can change between calls.
        last = params["messages"][-1]["content"][-1]
        assert last["text"] == "more" and "cache_control" not in last


class FakeGenerators:
    """Stand in for the model-backed generators and record how they were called.

    With `meet` set to a barrier, each call waits there until that many calls are running at once."""

    calls: list = []
    meet: asyncio.Barrier | None = None
    active = 0
    max_active = 0
    fail_with = None

    @classmethod
    def reset(cls):
        cls.calls, cls.meet, cls.active, cls.max_active, cls.fail_with = [], None, 0, 0, None

    async def _run(self, label, kwargs):
        cls = FakeGenerators
        cls.calls.append((label, kwargs["topic_id"], kwargs.get("cache_excerpts")))
        cls.active += 1
        cls.max_active = max(cls.max_active, cls.active)
        try:
            await asyncio.sleep(0)
            if cls.meet is not None:
                async with asyncio.timeout(10):  # fails when the jobs run one after another
                    await cls.meet.wait()
            if cls.fail_with is not None:
                raise cls.fail_with
        finally:
            cls.active -= 1

    async def generate_notes(self, **kwargs):
        await self._run("section_notes", kwargs)
        return {"content": "# Notes\n" + "word " * 100, "citations": [], "chunk_count": 1}

    async def generate_examples(self, **kwargs):
        await self._run(kwargs["example_type"].value, kwargs)
        return {"examples": [{"title": "E"}], "example_type": kwargs["example_type"].value,
                "difficulty_level": "medium"}

    async def generate_quiz(self, **kwargs):
        await self._run("topic_quiz", kwargs)
        return {"questions": [{"question_text": "Q"}], "total_questions": 1,
                "difficulty_level": "medium", "question_types": ["multiple_choice"]}


@pytest.fixture
def generators(monkeypatch, db):
    FakeGenerators.reset()
    for name in ("NotesGenerator", "ExamplesGenerator", "QuizGenerator"):
        monkeypatch.setattr(jobs, name, FakeGenerators)

    async def extract_concepts(topic_id):
        await FakeGenerators()._run("concepts", {"topic_id": topic_id})
        return SimpleNamespace(as_result=lambda: {"topic_id": topic_id, "concepts": 0})

    async def generate_warmup(topic_id):
        await FakeGenerators()._run("warmup", {"topic_id": topic_id})
        warmup_id = new_id()
        await db.execute(
            "INSERT INTO topic_quizzes (id, topic_id, questions, kind, created_at) "
            "VALUES ($1, $2, '[]'::jsonb, 'warmup', NOW())", warmup_id, topic_id)
        return {"warmup_id": warmup_id, "total_questions": 0, "dropped_unsupported": 0}

    monkeypatch.setattr(jobs, "extract_concepts", extract_concepts)
    monkeypatch.setattr(jobs, "generate_warmup", generate_warmup)
    return FakeGenerators


@pytest.fixture
def dispatched(monkeypatch):
    """Jobs the chain dispatches, instead of posting them to the service."""
    sent = []

    async def enqueue_job(job_id, job_type, data):
        sent.append({"job_id": job_id, "job_type": job_type, "data": data})
        return f"task-{job_id}"

    monkeypatch.setattr(generation_chain, "enqueue_job", enqueue_job)
    return sent


@pytest.fixture
async def course(db):
    """A user with a project and three confirmed topics, in course order."""
    user_id = await seed_user(db)
    project_id = await seed_project(db, user_id)
    topic_ids = []
    for index in range(3):
        topic_id = await seed_topic(db, project_id, f"Topic {index}")
        await db.execute("UPDATE topics SET order_index = $2, user_confirmed = TRUE WHERE id = $1", topic_id, index)
        topic_ids.append(topic_id)
    return SimpleNamespace(user_id=user_id, project_id=project_id, topics=topic_ids)


async def run_job(db, course, topic_id, content_type, max_attempts=3, **preferences):
    data = {"topicId": topic_id, "contentType": content_type, "preferences": preferences}
    job_id = await seed_job(db, course.user_id, project_id=course.project_id, input_data=data,
                            max_attempts=max_attempts)
    payload = JobPayload(jobId=job_id, jobType="generate_content", data=data)
    return job_id, await jobs.generate_content_job(payload)


class TestRegenerationCaching:
    async def test_the_first_generation_of_a_type_does_not_cache_and_a_regeneration_does(
        self, db, course, generators
    ):
        topic = course.topics[0]
        await run_job(db, course, topic, "solved_examples")
        await run_job(db, course, topic, "solved_examples", append=True)
        await run_job(db, course, topic, "interactive_examples")
        assert generators.calls == [
            ("solved", topic, False),
            ("solved", topic, True),
            ("interactive", topic, False),  # a different type has nothing to read yet
        ]


# ---- rate limits ------------------------------------------------------------------------------


def _error(cls, status, **headers):
    request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls("error", response=httpx2.Response(status, request=request, headers=headers), body=None)


class TestRetryAfter:
    def test_a_rate_limit_carries_the_retry_after_seconds(self):
        error = _translate_api_error(_error(anthropic.RateLimitError, 429, **{"retry-after": "7"}))
        assert isinstance(error, LLMRateLimitError) and error.retryable
        assert error.retry_after == 7


    def test_the_dispatcher_waits_for_retry_after_when_it_is_longer_than_its_backoff(self):
        assert retry_delay_seconds(1, None) == 0.5
        assert retry_delay_seconds(2, None) == 1.0
        assert retry_delay_seconds(1, "20") == 20.0
        assert retry_delay_seconds(3, "0.1") == 2.0
        assert retry_delay_seconds(1, "junk") == 0.5
        assert retry_delay_seconds(1, "9999") == 120.0


class RateLimitedMock(MockProvider):
    """The mock provider, rate limited for the first `failures` calls."""

    def __init__(self, failures, retry_after=None):
        self.failures, self.retry_after = failures, retry_after

    async def _simulate_call(self):
        if self.failures > 0:
            self.failures -= 1
            error = LLMRateLimitError("Anthropic rate limit: 429")
            error.retry_after = self.retry_after
            raise error


class TestRateLimitedJobs:
    @pytest.fixture
    def llm(self, monkeypatch):
        provider = RateLimitedMock(failures=1, retry_after=7)
        monkeypatch.setattr(LLMFactory, "_instance", provider)

        class Generator:
            async def generate_examples(self, **kwargs):
                result = await provider.generate_structured(
                    [LLMMessage(role="user", content="x")], SolvedExampleSet, purpose="solved_examples"
                )
                return {"examples": [e.model_dump() for e in result.examples], "example_type": "solved",
                        "difficulty_level": "medium"}

        monkeypatch.setattr(jobs, "ExamplesGenerator", Generator)
        return provider

    @pytest.mark.parametrize("retry_after", [7, None], ids=["with_retry_after", "without_retry_after"])
    async def test_a_rate_limit_answers_503_with_retry_after_and_the_job_waits_for_its_retry(self, db, course, llm, retry_after):
        llm.retry_after = retry_after
        job_id = await seed_job(db, course.user_id, project_id=course.project_id)
        payload = JobPayload(jobId=job_id, jobType="generate_content",
                             data={"topicId": course.topics[0], "contentType": "solved_examples", "preferences": {}})

        with pytest.raises(HTTPException) as raised:
            await jobs.generate_content_job(payload)

        assert raised.value.status_code == 503  # 5xx: the dispatcher retries
        if retry_after:
            assert raised.value.headers == {"Retry-After": "7"}
        else:  # the dispatcher is still asked to wait
            assert int(raised.value.headers["Retry-After"]) >= 1
        job = await get_job(db, job_id)
        # Back in pending with attempts left, so it still counts as the target's active job.
        assert (job["status"], job["error_code"], job["retryable"]) == ("pending", "LLM_RATE_LIMITED", True)
        assert job["attempt_count"] == 1 and job["max_attempts"] == 3

        # The retry the dispatcher makes goes through once the limit has passed.
        result = await jobs.generate_content_job(payload)
        assert result["status"] == "success"
        job = await get_job(db, job_id)
        assert (job["status"], job["attempt_count"]) == ("completed", 2)


# ---- concurrency ------------------------------------------------------------------------------


class WatchedMock(MockProvider):
    """Counts how many model calls are in flight."""

    def __init__(self):
        self.active = self.peak = 0

    async def _simulate_call(self):
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(0.02)
        finally:
            self.active -= 1


class TestConcurrencyLimit:
    @pytest.mark.parametrize("limit", [1, 3, 4])
    async def test_at_most_llm_max_concurrency_calls_run_at_once(self, monkeypatch, limit):
        monkeypatch.setattr(settings, "LLM_MAX_CONCURRENCY", limit)
        provider = WatchedMock()
        message = [LLMMessage(role="user", content="x")]
        await asyncio.gather(*[
            provider.generate_structured(message, SolvedExampleSet, purpose="solved_examples")
            for _ in range(12)
        ])
        assert provider.peak == limit

    async def test_interactive_calls_go_before_waiting_background_ones_and_are_never_starved(self, monkeypatch):
        from app.services.llm.limiter import background_lane

        monkeypatch.setattr(settings, "LLM_MAX_CONCURRENCY", 4)
        order: list[str] = []
        release = asyncio.Event()

        async def hold(name, lane):
            ctx = background_lane() if lane == "background" else None
            if ctx:
                ctx.__enter__()
            try:
                async with call_limit():
                    order.append(name)
                    await release.wait()
            finally:
                if ctx:
                    ctx.__exit__(None, None, None)

        # Background work may take at most 3 of the 4 slots, however many jobs are queued.
        background = [asyncio.create_task(hold(f"bg{i}", "background")) for i in range(5)]
        await asyncio.sleep(0.05)
        assert order == ["bg0", "bg1", "bg2"]
        # A student's call takes the free slot at once.
        student = asyncio.create_task(hold("student", "interactive"))
        await asyncio.sleep(0.05)
        assert order[-1] == "student"
        release.set()
        await asyncio.gather(*background, student)

    async def test_a_student_gets_a_busy_error_instead_of_waiting_for_ever(self, monkeypatch):
        from app.services.llm.base import LLMBusyError

        monkeypatch.setattr(settings, "LLM_MAX_CONCURRENCY", 2)
        monkeypatch.setattr(settings, "LLM_INTERACTIVE_WAIT_SECONDS", 0.1)
        release = asyncio.Event()

        async def hold():
            async with call_limit():
                await release.wait()

        holders = [asyncio.create_task(hold()) for _ in range(2)]
        await asyncio.sleep(0.05)
        with pytest.raises(LLMBusyError) as caught:
            async with call_limit():
                pass
        assert caught.value.code == "LLM_BUSY" and caught.value.retryable
        release.set()
        await asyncio.gather(*holders)


    async def test_a_slot_is_released_when_the_call_fails(self, monkeypatch):
        monkeypatch.setattr(settings, "LLM_MAX_CONCURRENCY", 1)
        with pytest.raises(RuntimeError):
            async with call_limit():
                raise RuntimeError("boom")
        async with asyncio.timeout(1):
            async with call_limit():
                pass


class TestTopicSerialisation:
    async def test_generation_jobs_for_one_topic_overlap_and_the_extraction_excludes_them(self, db, course, generators):
        from app.services.locks import topic_lock

        topic = course.topics[0]
        # Content jobs take the topic's lock shared, so jobs of one topic run side by side.
        generators.meet = asyncio.Barrier(3)
        await asyncio.gather(
            run_job(db, course, topic, "solved_examples"),
            run_job(db, course, topic, "interactive_examples"),
            run_job(db, course, topic, "topic_quiz"),
        )
        assert len(generators.calls) == 3
        assert generators.max_active == 3
        generators.meet = None

        # Concept extraction takes it exclusive: a generation job waits until it is done.
        generators.calls.clear()
        async with topic_lock(f"topic:{topic}", exclusive=True):
            job = asyncio.create_task(run_job(db, course, topic, "solved_examples"))
            await asyncio.sleep(0.6)
            assert generators.calls == []
        await asyncio.wait_for(job, 5)
        assert len(generators.calls) == 1

        # ...and an extraction waits for the content jobs that are running.
        generators.calls.clear()
        async with topic_lock(f"topic:{topic}", exclusive=False):
            extraction = asyncio.create_task(run_job(db, course, topic, "concepts"))
            await asyncio.sleep(0.6)
            assert generators.calls == []
        await asyncio.wait_for(extraction, 5)
        assert [call[0] for call in generators.calls] == ["concepts"]

    async def test_a_failed_job_releases_the_topic(self, db, course, generators):
        topic = course.topics[0]
        generators.fail_with = RuntimeError("boom")
        with pytest.raises(HTTPException):
            await run_job(db, course, topic, "solved_examples")
        generators.fail_with = None
        async with asyncio.timeout(5):
            await run_job(db, course, topic, "topic_quiz")  # an exclusive lock still held would time this out


# ---- the generation chain ---------------------------------------------------------------------


async def stored_types(db, topic_id):
    rows = await db.fetch("SELECT content_type FROM topic_content WHERE topic_id = $1", topic_id)
    return {row["content_type"] for row in rows}


async def finish_chain(db, course, dispatched, topic_id, content_type, **preferences):
    """Run one job, then run each job the chain dispatches in turn. The order jobs ran in."""
    ran = [(topic_id, content_type)]
    await run_job(db, course, topic_id, content_type, **preferences)
    while dispatched:
        job = dispatched.pop(0)
        data = job["data"]
        ran.append((data["topicId"], data["contentType"]))
        # The dispatched job row already exists: run it as the service would.
        await jobs.generate_content_job(
            JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=data)
        )
    return ran


async def put_concept(db, course, topic_id):
    await db.execute(
        "INSERT INTO concepts (id, project_id, topic_id, name, summary, kind, order_index) "
        "VALUES ($1, $2, $3, 'Mean', 'The average.', 'concept', 0)", new_id(), course.project_id, topic_id)


def queued(dispatched):
    return [(job["data"]["topicId"], job["data"]["contentType"]) for job in dispatched]


def types_of(dispatched):
    return [job["data"]["contentType"] for job in dispatched]


class TestGenerationChain:

    async def test_concepts_queue_the_four_writers_and_the_quiz_waits_for_three_of_them(
        self, db, course, generators, dispatched
    ):
        topic = course.topics[0]
        await run_job(db, course, topic, "concepts", prepare_rest=True)
        assert types_of(dispatched) == ["warmup", "section_notes", "solved_examples", "interactive_examples"]
        # Every job of the run carries the run's id: the job that started it.
        runs = {job["data"]["preferences"]["run_id"] for job in dispatched}
        assert len(runs) == 1 and await db.fetchval("SELECT COUNT(*) FROM processing_jobs WHERE id = $1", runs.pop()) == 1

        later = dispatched[:]
        dispatched.clear()
        for job in later[:3]:  # warm-up, notes, solved examples: the practice is still unwritten
            await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        assert dispatched == []
        job = later[3]
        await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        assert types_of(dispatched) == ["topic_quiz"]
        assert await stored_types(db, topic) == {"section_notes", "solved_examples", "interactive_examples"}

    async def test_the_whole_graph_runs_and_stops(self, db, course, generators, dispatched):
        topic = course.topics[0]
        ran = await finish_chain(db, course, dispatched, topic, "concepts", prepare_rest=True)

        assert sorted(content_type for _, content_type in ran) == sorted(
            ["concepts", "warmup", "section_notes", "solved_examples", "interactive_examples", "topic_quiz"])
        assert ran[-1][1] == "topic_quiz"
        assert {t for t, _ in ran} == {topic}  # prepare_rest stays on this topic
        assert await stored_types(db, topic) == {
            "section_notes", "solved_examples", "interactive_examples", "topic_quiz",
        }

    async def test_a_run_that_starts_with_a_later_type_fans_out_at_once(self, db, course, generators, dispatched):
        topic = course.topics[0]
        await put_concept(db, course, topic)
        await run_job(db, course, topic, "section_notes", prepare_rest=True)
        assert types_of(dispatched) == ["warmup", "solved_examples", "interactive_examples"]

    async def test_siblings_finishing_together_queue_the_quiz_once(self, db, course, generators, dispatched):
        topic = course.topics[0]
        await put_concept(db, course, topic)
        generators.meet = asyncio.Barrier(3)  # all three writers are running when any one finishes
        await asyncio.gather(
            run_job(db, course, topic, "section_notes", prepare_rest=True),
            run_job(db, course, topic, "solved_examples", prepare_rest=True),
            run_job(db, course, topic, "interactive_examples", prepare_rest=True),
        )
        assert types_of(dispatched).count("topic_quiz") == 1
        quiz = [job for job in dispatched if job["data"]["contentType"] == "topic_quiz"]
        row = await db.fetchrow("SELECT status FROM processing_jobs WHERE id = $1", quiz[0]["job_id"])
        assert row["status"] == "pending"

    async def test_a_failed_required_type_is_not_queued_again_and_its_dependents_wait(
        self, db, course, generators, dispatched
    ):
        topic = course.topics[0]
        await put_concept(db, course, topic)
        generators.fail_with = RuntimeError("model down")
        with pytest.raises(HTTPException):
            await run_job(db, course, topic, "section_notes", max_attempts=1, prepare_rest=True)
        start = await db.fetchval(
            "SELECT id FROM processing_jobs WHERE input_data->>'contentType' = 'section_notes' AND status = 'failed'")
        generators.fail_with = None
        # The failure was the run's own job: the other writers were queued when it started, nothing new now.
        assert types_of(dispatched) == ["warmup", "solved_examples", "interactive_examples"]
        later = dispatched[:]
        dispatched.clear()
        for job in later:
            await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        # Notes failed in this run: a sibling finishing later does not queue them again or start the quiz.
        assert dispatched == []
        assert await stored_types(db, topic) == {"solved_examples", "interactive_examples"}
        row = await db.fetchrow("SELECT status FROM processing_jobs WHERE id = $1", start)
        assert row["status"] == "failed"

    async def test_a_supporting_type_that_failed_does_not_hold_back_what_needs_it(
        self, db, course, generators, dispatched
    ):
        topic = course.topics[0]
        generators.fail_with = RuntimeError("model down")
        with pytest.raises(HTTPException):
            await run_job(db, course, topic, "concepts", max_attempts=1, prepare_rest=True)
        generators.fail_with = None
        assert types_of(dispatched) == ["warmup", "section_notes", "solved_examples", "interactive_examples"]

    async def test_a_failure_that_will_be_retried_decides_nothing(self, db, course, generators, dispatched):
        generators.fail_with = RuntimeError("model down")
        with pytest.raises(HTTPException):
            await run_job(db, course, course.topics[0], "concepts", prepare_rest=True)  # attempts left
        assert dispatched == []

    async def test_types_with_a_job_in_flight_are_not_queued_twice(self, db, course, generators, dispatched):
        topic = course.topics[0]
        await seed_job(db, course.user_id, project_id=course.project_id, status="processing",
                       input_data={"topicId": topic, "contentType": "warmup"},
                       target_key=f"content:{topic}:warmup")
        await run_job(db, course, topic, "concepts", prepare_rest=True)
        assert types_of(dispatched) == ["section_notes", "solved_examples", "interactive_examples"]

    async def test_the_chain_stops_when_the_daily_allowance_is_used_up(
        self, db, course, generators, dispatched, monkeypatch
    ):
        monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
        topic = course.topics[0]
        queue = dict(user_id=course.user_id, project_id=course.project_id, topic_id=topic,
                     preferences={"prepare_rest": True}, job_id=new_id())
        assert len(await generation_chain.continue_chain(**queue)) == 1  # under budget: queued
        assert len(dispatched) == 1
        await seed_usage(db, course.user_id, 2.0)
        dispatched.clear()
        assert await generation_chain.continue_chain(**queue) == []
        assert dispatched == []

    async def test_prepare_all_goes_through_the_course_one_topic_at_a_time(
        self, db, course, generators, dispatched
    ):
        first = course.topics[0]
        ran = await finish_chain(db, course, dispatched, first, "concepts", prepare_all=True)

        # Topic by topic: every job of a topic finishes before the next topic's concepts start.
        topics = [course.topics.index(t) for t, _ in ran]
        assert topics == sorted(topics) and set(topics) == {0, 1, 2}
        for index in range(3):
            assert [c for t, c in ran if t == course.topics[index]][0] == "concepts"
            assert [c for t, c in ran if t == course.topics[index]][-1] == "topic_quiz"

    async def test_prepare_all_waits_for_the_topic_to_settle_before_the_next(self, db, course, generators, dispatched):
        first, second, _ = course.topics
        await put_concept(db, course, first)
        await run_job(db, course, first, "section_notes", prepare_all=True)
        assert {t for t, _ in queued(dispatched)} == {first}
        # The first topic's other writers are still in flight: finishing one does not start topic two.
        job = dispatched.pop(0)
        await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        assert {t for t, _ in queued(dispatched)} == {first}
        while dispatched and all(t == first for t, _ in queued(dispatched)):
            job = dispatched.pop(0)
            await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        assert (second, "concepts") in queued(dispatched)

    async def test_prepare_all_skips_a_topic_that_cannot_be_generated(self, db, course, generators, dispatched):
        first, second, _ = course.topics
        await put_concept(db, course, first)
        generators.fail_with = NoSourceMaterialError("No source material")
        with pytest.raises(HTTPException) as raised:
            await run_job(db, course, first, "section_notes", prepare_all=True)
        assert raised.value.status_code == 400
        # The other writers were queued when the run started; the topic is left alone once they have settled.
        assert types_of(dispatched) == ["warmup", "solved_examples", "interactive_examples"]
        for job in dispatched[:]:
            dispatched.remove(job)
            with pytest.raises(HTTPException):
                await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        # The run moves on to the second topic, starting with its concepts.
        assert queued(dispatched) == [(second, "concepts")]

    async def test_prepare_all_stops_when_a_required_type_fails_for_another_reason(
        self, db, course, generators, dispatched
    ):
        first = course.topics[0]
        await put_concept(db, course, first)
        generators.fail_with = RuntimeError("model down")
        with pytest.raises(HTTPException):
            await run_job(db, course, first, "section_notes", max_attempts=1, prepare_all=True)
        generators.fail_with = None
        for job in dispatched[:]:
            dispatched.remove(job)
            await jobs.generate_content_job(JobPayload(jobId=job["job_id"], jobType=job["job_type"], data=job["data"]))
        assert dispatched == []  # no quiz, and no second topic

    async def test_a_failed_dispatch_marks_the_new_job_undelivered(self, db, course, generators, monkeypatch):
        async def broken(job_id, job_type, data):
            raise RuntimeError("queue down")

        monkeypatch.setattr(generation_chain, "enqueue_job", broken)
        await run_job(db, course, course.topics[0], "concepts", prepare_rest=True)
        row = await db.fetchrow("SELECT status, error_code, retryable FROM processing_jobs WHERE target_key = $1",
                                f"content:{course.topics[0]}:warmup")
        assert (row["status"], row["error_code"], row["retryable"]) == ("failed", "ENQUEUE_FAILED", True)


