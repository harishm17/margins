"""Warm-up (pretest) bank generator.

Five choice-only questions on the topic's objectives, tagged easy, medium or hard, so the app can
pick three by bracketing (start medium, up after a confident right answer, down after a wrong or
guessed one). The bank is stored as the topic's `topic_quizzes` row with kind 'warmup', replacing
the one before. It is not a quiz set: queries that list quiz sets filter on kind.
"""
import json
import logging
from datetime import UTC, datetime
from typing import Dict, List

from app.db.connection import UTC_NOW, execute_in_transaction
from app.services.content_generator.context import (
    NoSourceMaterialError,
    attach_sources,
    block_identity,
    content_messages,
    map_identity,
    do_not_repeat_block,
    fetch_concepts,
    fetch_confusable_neighbours,
    fetch_topic_context,
    format_concept_block,
    name_in_instructions,
    resolve_concept_ids,
)
from app.services.content_generator.quiz import CHOICE_RULES, RULE_IN_EXCERPTS, SOURCE_EXCERPTS_RULE, minimum_usable
from app.services.content_generator.refill import refill_figures, refill_once, refill_wanted
from app.services.content_generator.support_check import check_support
from app.services.llm.base import LLMMessage, LLMOutputError
from app.services.llm.factory import LLMFactory
from app.services.llm.schemas import WarmupSetV2
from app.services.llm.caps import output_cap
from app.services.llm.slot import digest, llm_slot, source_digest

logger = logging.getLogger(__name__)

WARMUP_QUESTIONS = 5
WARMUP_LEVELS = ("easy", "medium", "hard")
WARMUP_TYPES = ("multiple_choice", "true_false")

# A student who has not read yet gets the first question at medium and mostly misses, so the bank
# is deeper on the easy side than on the hard side.
WARMUP_MIX = "two easy, two medium and one hard"
WARMUP_WANTED = {"easy": 2, "medium": 2, "hard": 1}

# The option rules are the shared CHOICE_RULES. A hard question is one mix-up
# resisted, not two ideas combined: the student has not read yet, and "combined with another" contradicted "one idea per
# question" two lines above it.
WARMUP_INSTRUCTIONS = (
    """Write {count} warm-up questions on "{topic}" from the excerpts above. The student answers some of them before reading, to find out what they already know and to prime what they are about to read.

- Ask about the objectives of the topic, one idea per question. Use only multiple_choice and true_false questions; no calculations.
- Tag each question's difficulty as easy, medium or hard. The set has {mix}. Easy questions ask for a definition or a plain fact, medium questions apply an idea to a small case, and hard questions turn on a common mix-up the student has to resist. A hard question still tests one idea. """
    + RULE_IN_EXCERPTS
    + """
"""
    + CHOICE_RULES
    + """
- true_false: correct_answer is a boolean.
- The explanation says why the answer is right in one sentence; the student reads the material afterwards, so keep it short.
- Set `mode` to recall on every question.
"""
    + SOURCE_EXCERPTS_RULE
    + """
{concepts}"""
)


def _usable_bank(questions: List[Dict]) -> List[Dict]:
    """Choice-only questions with a difficulty of easy, medium or hard. A question without one
    is kept as medium. The bank has at most WARMUP_QUESTIONS, aiming at the mix the prompt asks
    for so that every level the bracketing can reach is there, ordered easy, medium, hard."""
    bank: List[Dict] = []
    for question in questions:
        if question["question_type"] not in WARMUP_TYPES:
            continue
        level = str(question.get("difficulty") or "").strip().lower()
        question["difficulty"] = level if level in WARMUP_LEVELS else "medium"
        bank.append(question)
    wanted = WARMUP_WANTED
    chosen: List[Dict] = []
    for level in WARMUP_LEVELS:
        chosen += [q for q in bank if q["difficulty"] == level][: wanted[level]]
    # Too few of a level: fill from what is left, in the order the model wrote it.
    chosen += [q for q in bank if not any(q is c for c in chosen)][: WARMUP_QUESTIONS - len(chosen)]
    chosen.sort(key=lambda q: WARMUP_LEVELS.index(q["difficulty"]))
    return chosen


def warmup_messages(
    topic_name: str, topic_description: str, chunks: List[Dict], count: int, mix: str, concept_block: str,
    course_map: str = "", avoid: str = "",
) -> List[LLMMessage]:
    """The request that asks for `count` warm-up questions at the levels in `mix` (one function, so the contract test
    builds the same one)."""
    instructions = WARMUP_INSTRUCTIONS.format(count=count, topic=name_in_instructions(topic_name), mix=mix, concepts=concept_block)
    return content_messages(topic_name, topic_description, chunks, instructions + avoid, course_map=course_map)


async def generate_warmup(topic_id: str) -> Dict:
    """Generate the topic's warm-up bank and store it as `topic_quizzes kind='warmup'`.

    Raises NoSourceMaterialError for a topic without excerpts and LLMOutputError when fewer than
    three usable questions come back (a wrong option without a misconception drops its question).
    """
    context = await fetch_topic_context(topic_id)
    chunks = context.chunks
    if not chunks:
        raise NoSourceMaterialError(f"No source material is mapped to topic {topic_id}")
    concepts = await fetch_concepts(topic_id)
    neighbours = await fetch_confusable_neighbours(topic_id)

    async def ask(count: int, mix: str, avoid: str = "") -> tuple[List[Dict], int]:
        with llm_slot(
            "warmup", topic=context.topic["name"], about=digest(context.topic.get("description") or ""), files=source_digest(chunks),
            count=count, mix=mix, map=map_identity(context.course_map),
            concepts=block_identity(format_concept_block(concepts, neighbours)), attempt=2 if avoid else 1,
        ):
            result = await LLMFactory.get_provider().generate_structured(
                warmup_messages(
                    context.topic["name"], context.topic.get("description") or "", chunks, count, mix,
                    format_concept_block(concepts, neighbours), context.course_map, avoid,
                ),
                WarmupSetV2,
                max_tokens=output_cap("warmup"),
                purpose="warmup",
            )
        return await check_support([q for q in result.usable() if q["question_type"] in WARMUP_TYPES], chunks)

    supported, dropped = await ask(WARMUP_QUESTIONS, WARMUP_MIX)
    questions = _usable_bank(supported)
    refilled = 0
    if refill_wanted(len(questions), minimum_usable(WARMUP_QUESTIONS)):
        # Finding 102: ask once for the questions the checks removed, at the levels the bank lacks.
        async def regenerate(missing: int) -> List[Dict]:
            have = [q["difficulty"] for q in questions]
            lacking = {level: max(0, n - have.count(level)) for level, n in WARMUP_WANTED.items()}
            mix = ", ".join(f"{n} {level}" for level, n in lacking.items() if n) or f"{missing} medium"
            nonlocal dropped
            more, more_dropped = await ask(missing, mix, do_not_repeat_block(supported))
            dropped += more_dropped
            return more

        more_questions, _ = await refill_once(supported, WARMUP_QUESTIONS, minimum_usable(WARMUP_QUESTIONS), regenerate)
        before = len(questions)
        questions = _usable_bank(more_questions)
        refilled = max(0, len(questions) - before)
    if len(questions) < minimum_usable(WARMUP_QUESTIONS):
        raise LLMOutputError(
            f"Warm-up had {len(questions)} usable questions of {WARMUP_QUESTIONS} requested"
        )
    resolve_concept_ids(questions, concepts, chunks, neighbours)
    attach_sources(questions, chunks)

    async def write(conn) -> str:
        await conn.execute("DELETE FROM topic_quizzes WHERE topic_id = $1 AND kind = 'warmup'", topic_id)
        return await conn.fetchval(
            f"""
            INSERT INTO topic_quizzes (id, topic_id, questions, kind, created_at)
            VALUES (gen_random_uuid()::text, $1, $2::jsonb, 'warmup', {UTC_NOW})
            RETURNING id
            """,
            topic_id,
            json.dumps(questions),
        )

    warmup_id = await execute_in_transaction(write)
    logger.info("Warm-up for topic %s: %s questions", topic_id, len(questions))
    return {
        "warmup_id": warmup_id,
        "questions": questions,
        "total_questions": len(questions),
        "dropped_unsupported": dropped,
        **refill_figures(WARMUP_QUESTIONS, len(questions), refilled),
        "generated_at": datetime.now(UTC).isoformat(),
    }
