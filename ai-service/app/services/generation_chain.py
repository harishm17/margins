"""Queue a topic's study content as a dependency graph, and whole courses one topic at a time.

Content is generated on demand. Opening a topic with nothing written starts its concepts; the
other types are queued here as soon as what they read is stored, so they are ready by the time the
student gets to them and nothing waits for a job it does not depend on. The graph lives on the
server (in the completion path of the generate-content job) so it keeps going when the student
closes the tab.

`CONTENT_GRAPH` says which types each type needs. A type is ready when every type it needs is
stored (or, for the supporting types concepts and warm-up, has failed in this run). With concepts
stored, the warm-up, notes, worked examples and practice are ready together and run side by side;
the quiz is ready once the notes and both example sets are stored, because it reads them (the
digest of what the topic already shows, so its questions do not reuse their cases).
`CONTENT_ORDER` is the order a student meets the types in (the frontend shows that order, and
keeps its own copy: frontend/src/lib/learning/topic-preparation.ts); it does not decide when a type
may start.

`plan_next_jobs` creates a job for every type of the topic that is ready and has no content and no
job. It runs when a chain job starts (so a run that begins with a later type fans out at once), and
once a chain job has been marked completed or failed, so a job decides from what its siblings have
settled and not from what they are still doing: of two jobs finishing together, the later one sees
the other as settled. Two plans that create the same job are harmless: `create_job` refuses a
second job for a target that has one active.

A job carries the run in its preferences:

- `prepare_rest`: plan this topic's graph.
- `prepare_all` ("Prepare all topics now"): when the topic has nothing left that can run and no job
  in flight, go on to the next topic in course order that is missing something. One topic's graph is
  in flight per project at a time.
- `prepare_concepts`: `prepare_all` limited to the concepts type, started when a course has no
  concepts yet.
- `run_id`: names the run. The job that starts a run is the run's id (it carries none); every job
  planned from it carries it. What failed in the run is read back from `processing_jobs`: the
  failed jobs whose id or `run_id` is the run's.

A failed supporting type (concepts, warm-up) does not end the run: the types that need it are
still written. A failed required type (notes, either example set, quiz) is not queued again in the
run; the types that need it do not start; the independent types already ready still run; the run
then stops, the failed job is shown with its Try again button, and no later topic is started. The
one exception is a topic that cannot be generated at all (no source material, or the model refuses
it): a `prepare_all` run leaves it alone and goes on to the next topic. The run also stops when the
daily AI allowance is used up.

Once every confirmed topic of a unit has had its concepts extracted (or tried), a `link_concepts`
job for the unit is queued (`plan_link_job`); it runs again whenever a topic of an already linked
unit is extracted again.
"""
import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from app.errors import describe_exception
from app.db.connection import execute_one, execute_query
from app.services import ai_status
from app.services.budget import over_budget_message
from app.services.dispatch import enqueue_job, mark_undelivered
from app.services.job_runner import create_job

logger = logging.getLogger(__name__)

# The order a student meets the types in (shown in this order; the frontend keeps its own copy).
CONTENT_ORDER = ("concepts", "warmup", "section_notes", "solved_examples", "interactive_examples", "topic_quiz")
# Each type with the types it needs stored before it may start.
CONTENT_GRAPH: Dict[str, tuple] = {
    "concepts": (),
    "warmup": ("concepts",),
    "section_notes": ("concepts",),
    "solved_examples": ("concepts",),
    "interactive_examples": ("concepts",),
    "topic_quiz": ("section_notes", "solved_examples", "interactive_examples"),
}
# Supporting types: a type that needs one of these may start when it has failed in this run.
OPTIONAL_TYPES = ("concepts", "warmup")
# Failures of a required type that mean the topic cannot be generated at all.
UNGENERABLE_CODES = ("NO_SOURCE_MATERIAL", "LLM_REFUSED")
CHAIN_FLAGS = ("prepare_rest", "prepare_all", "prepare_concepts")


def chain_preferences(preferences: Dict[str, Any], run_id: Optional[str] = None) -> Dict[str, Any]:
    """The flags a follow-up job inherits, and the run they belong to (`run_id`, or the one already carried)."""
    flags: Dict[str, Any] = {flag: True for flag in CHAIN_FLAGS if preferences.get(flag)}
    run = preferences.get("run_id") or run_id
    if flags and run:
        flags["run_id"] = str(run)
    return flags


def content_target(topic_id: str, content_type: str) -> str:
    """The job target key; the frontend builds the same one (generateContentTarget)."""
    return f"content:{topic_id}:{content_type}"


@dataclass
class TopicProgress:
    """Where one topic stands in a run. `stored`: types with content. `in_flight`: types with a job pending
    or processing. `failed`: types whose job failed in this run and that have no content, with the error code."""

    stored: set = field(default_factory=set)
    in_flight: set = field(default_factory=set)
    failed: Dict[str, Optional[str]] = field(default_factory=dict)

    def ready(self, content_type: str) -> bool:
        return all(
            needed in self.stored or (needed in OPTIONAL_TYPES and needed in self.failed)
            for needed in CONTENT_GRAPH[content_type]
        )

    @property
    def ungenerable(self) -> bool:
        """A required type failed for a reason that means the topic cannot be generated at all."""
        return any(
            content_type not in OPTIONAL_TYPES and code in UNGENERABLE_CODES
            for content_type, code in self.failed.items()
        )

    @property
    def stopped(self) -> bool:
        """A required type failed in this run, so the run does not go on to other topics."""
        return any(content_type not in OPTIONAL_TYPES for content_type in self.failed)

    def to_plan(self, only: Optional[tuple] = None) -> List[str]:
        """The types ready to start: ready, no content, no job, not failed in this run. In CONTENT_ORDER."""
        if self.ungenerable:
            return []
        return [
            content_type
            for content_type in (only or CONTENT_ORDER)
            if content_type not in self.stored
            and content_type not in self.in_flight
            and content_type not in self.failed
            and self.ready(content_type)
        ]


# Jobs are looked up by the topic in their input as `input_data #> '{topicId}' = to_jsonb(...)`, the expression the index
# processing_jobs_input_topic_id_idx is on. Any other spelling (`->>`) reads every job there is.


async def topic_progress(topic_id: str, run_id: Optional[str] = None) -> TopicProgress:
    """The topic's stored types, the types with a job in flight, and (given the run) the types that failed in it.

    Concepts count as stored when the topic has an active concept or an extraction finished (a topic that
    yields none is not asked again), the warm-up when its bank exists.
    """
    stored_rows = await execute_query(
        """
        SELECT content_type FROM topic_content WHERE topic_id = $1
        UNION
        SELECT 'concepts'
        WHERE EXISTS (SELECT 1 FROM concepts WHERE topic_id = $1 AND status = 'active')
           OR EXISTS (
                SELECT 1 FROM processing_jobs
                WHERE job_type = 'generate_content' AND status = 'completed'
                  AND input_data #> '{topicId}' = to_jsonb($1::text) AND input_data->>'contentType' = 'concepts')
        UNION
        SELECT 'warmup'
        WHERE EXISTS (SELECT 1 FROM topic_quizzes WHERE topic_id = $1 AND kind = 'warmup')
        """,
        topic_id,
    )
    active_rows = await execute_query(
        """
        SELECT DISTINCT input_data->>'contentType' AS content_type
        FROM processing_jobs
        WHERE job_type = 'generate_content'
          AND status IN ('pending', 'processing')
          AND input_data #> '{topicId}' = to_jsonb($1::text)
        """,
        topic_id,
    )
    progress = TopicProgress(
        stored={row["content_type"] for row in stored_rows},
        in_flight={row["content_type"] for row in active_rows},
    )
    if run_id:
        failed_rows = await execute_query(
            """
            SELECT input_data->>'contentType' AS content_type, error_code
            FROM processing_jobs
            WHERE job_type = 'generate_content' AND status = 'failed'
              AND input_data #> '{topicId}' = to_jsonb($1::text)
              AND (id = $2 OR input_data->'preferences'->>'run_id' = $2)
            ORDER BY created_at
            """,
            topic_id,
            run_id,
        )
        for row in failed_rows:
            if row["content_type"] not in progress.stored:
                progress.failed[row["content_type"]] = row["error_code"]
    return progress


@dataclass
class PlannedJob:
    """A job that has a row but has not been dispatched yet."""

    job_id: str
    data: Dict[str, Any]
    job_type: str = "generate_content"


async def _create_job(
    *, user_id: str, project_id: str, topic_id: str, content_type: str, preferences: Dict[str, Any]
) -> Optional[PlannedJob]:
    """Create one generate-content job. None when one is already active for the target."""
    data = {"topicId": topic_id, "contentType": content_type, "preferences": preferences}
    job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="generate_content",
        stage="generating",
        input_data=data,
        target_key=content_target(topic_id, content_type),
    )
    if not created:
        logger.info("Generation of %s for topic %s is already active (%s)", content_type, topic_id, job_id)
        return None
    return PlannedJob(job_id, data)


async def dispatch(planned: Optional[PlannedJob]) -> Optional[str]:
    """Send a planned job to the job endpoint. Returns its id, or None if nothing was sent."""
    if planned is None:
        return None
    try:
        await enqueue_job(planned.job_id, planned.job_type, planned.data)
    except Exception as exc:
        logger.error("Could not dispatch %s job %s: %s", planned.job_type, planned.job_id, exc)
        await mark_undelivered(planned.job_id, describe_exception(exc))
        return None
    logger.info("Queued %s %s (job %s)", planned.job_type, planned.data, planned.job_id)
    return planned.job_id


async def _next_topic_ids(project_id: str, after_topic_id: str) -> List[str]:
    """Confirmed topics that come after this one in course order."""
    rows = await execute_query(
        """
        SELECT id FROM topics
        WHERE project_id = $1 AND user_confirmed
        ORDER BY order_index, created_at, id
        """,
        project_id,
    )
    ids = [row["id"] for row in rows]
    return ids[ids.index(after_topic_id) + 1 :] if after_topic_id in ids else []


async def plan_next_jobs(
    *,
    user_id: str,
    project_id: Optional[str],
    topic_id: str,
    preferences: Dict[str, Any],
    job_id: str,
) -> List[PlannedJob]:
    """Create a job for every type of the topic that is ready and missing, and, for a `prepare_all`
    run whose topic has nothing left that can run and no job in flight, for the next topic that is
    missing something. `preferences` and `job_id` are those of the job this runs for (a job that has
    just started, or one that has been marked completed or failed): the job's id is the run's id
    unless its preferences carry one. `dispatch` sends each planned job.

    Call it once a finished job is marked completed or failed (`JobOutcome.after`, the handler's
    `after_failure`), so that of siblings finishing together the later one sees the others as
    settled. A topic whose jobs are still running is left alone; the last one to finish plans on.
    """
    flags = chain_preferences(preferences, job_id)
    if not flags or not project_id:
        return []
    if await over_budget_message(user_id):
        logger.info("Stopping the generation chain for project %s: the daily allowance is used up", project_id)
        return []
    if not (await ai_status.get_status()).available:
        # The student starts the rest again once the AI is back; a queued job would only fail.
        logger.info("Stopping the generation chain for project %s: the AI is unavailable", project_id)
        return []

    prepare_concepts = bool(flags.get("prepare_concepts"))
    only = ("concepts",) if prepare_concepts else None
    run_id = flags["run_id"]
    walk = bool(flags.get("prepare_all") or prepare_concepts)

    topic_ids = [topic_id] + (await _next_topic_ids(project_id, topic_id) if walk else [])
    for index, current in enumerate(topic_ids):
        progress = await topic_progress(current, run_id)
        planned = [
            await _create_job(
                user_id=user_id, project_id=project_id, topic_id=current, content_type=content_type,
                preferences=flags,
            )
            for content_type in progress.to_plan(only)
        ]
        planned = [job for job in planned if job is not None]
        if planned or progress.in_flight:
            return planned  # one topic's graph at a time
        if progress.stopped and not progress.ungenerable:
            logger.info("Stopping the generation chain for project %s: a type failed for topic %s", project_id, current)
            return []
        # This topic has nothing left that can run (finished, or left alone): the run goes on.
    return []


async def plan_link_job(*, user_id: str, project_id: Optional[str], topic_id: str) -> Optional[PlannedJob]:
    """The link_concepts job for the topic's unit, once every confirmed topic of the unit has had
    its concepts extracted (or tried; a topic that failed does not hold the unit back). None for
    a topic outside a unit, a unit of one topic, or a unit with a topic not reached yet.

    Call it once the finished job is marked completed or failed (`JobOutcome.after`, the
    handler's `after_failure`), so that of two extractions finishing together the later one sees
    the other as settled and queues the link.
    """
    row = await execute_one(
        """
        SELECT t.unit_id,
               (SELECT COUNT(*) FROM topics o WHERE o.unit_id = t.unit_id AND o.user_confirmed) AS topics,
               (SELECT COUNT(*) FROM topics o
                WHERE o.unit_id = t.unit_id AND o.user_confirmed
                  AND NOT EXISTS (SELECT 1 FROM concepts c WHERE c.topic_id = o.id AND c.status = 'active')
                  AND NOT EXISTS (
                        SELECT 1 FROM processing_jobs j
                        WHERE j.job_type = 'generate_content' AND j.status IN ('completed', 'failed')
                          AND j.input_data #> '{topicId}' = to_jsonb(o.id) AND j.input_data->>'contentType' = 'concepts')
               ) AS unsettled
        FROM topics t WHERE t.id = $1
        """,
        topic_id,
    )
    if not row or not row["unit_id"] or row["topics"] < 2 or row["unsettled"] > 0:
        return None
    if await over_budget_message(user_id) or not (await ai_status.get_status()).available:
        return None
    data = {"unitId": row["unit_id"]}
    job_id, created = await create_job(
        user_id=user_id,
        project_id=project_id,
        job_type="link_concepts",
        stage="generating",
        input_data=data,
        target_key=f"link:{row['unit_id']}",
    )
    return PlannedJob(job_id, data, "link_concepts") if created else None


async def plan_relink_job(*, job_id: str, unit_id: str, user_id: str, project_id: Optional[str]) -> Optional[PlannedJob]:
    """A link job for the unit again, when a topic of the unit finished its extraction while this
    link job (`job_id`) was running: its own request to link was dropped as a duplicate, and the
    link may have read the concepts before they were stored."""
    row = await execute_one(
        """
        SELECT t.id
        FROM processing_jobs j
        JOIN topics t ON to_jsonb(t.id) = j.input_data #> '{topicId}'
        WHERE j.job_type = 'generate_content' AND j.status IN ('completed', 'failed')
          AND j.input_data->>'contentType' = 'concepts'
          AND t.unit_id = $1
          AND j.completed_at > (SELECT started_at FROM processing_jobs WHERE id = $2)
        LIMIT 1
        """,
        unit_id,
        job_id,
    )
    if not row:
        return None
    return await plan_link_job(user_id=user_id, project_id=project_id, topic_id=row["id"])


async def continue_chain(**kwargs: Any) -> List[str]:
    """plan_next_jobs and dispatch each in one step. Returns the new jobs' ids."""
    sent = [await dispatch(planned) for planned in await plan_next_jobs(**kwargs)]
    return [job_id for job_id in sent if job_id]


async def content_exists(topic_id: str, content_type: str) -> bool:
    """Whether the topic already has this type, so generating it again is a regeneration."""
    row = await execute_one(
        """
        SELECT EXISTS (
            SELECT 1 FROM topic_content WHERE topic_id = $1 AND content_type = $2
        ) OR EXISTS (
            SELECT 1 FROM topic_quizzes WHERE topic_id = $1 AND kind IN ('standard', 'retry') AND $2 = 'topic_quiz'
        ) AS present
        """,
        topic_id,
        content_type,
    )
    return bool(row and row["present"])
