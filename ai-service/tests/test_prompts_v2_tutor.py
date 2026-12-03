"""Prompt audit, tutor area: the audited schemas and prompts, and the shapes the code after the model call works with."""
import re
from unittest.mock import patch

import anthropic
import pytest

from app.services import recall_grader
from app.services.llm.mock_provider import MockProvider
from app.services.llm.schemas import (
    ClaimVerdict,
    LeakVerdict,
    PracticeStep,
    PracticeTutorReply,
    PracticeTutorReplyV2,
    PracticeTutorRequest,
    ReaderCheckReply,
    ReaderCheckReplyV2,
    ReaderClaim,
    ReaderTutorReply,
    ReaderTutorReplyV2,
    ReaderTutorRequest,
    RecallClaim,
    RecallGradeRequest,
    RecallGradeResult,
    RecallGradeResultV2,
    TutorMistake,
)
from app.services.tutor.practice import build_messages, tutor_reply
from app.services.tutor.reader import reader_reply


class Scripted(MockProvider):
    def __init__(self, replies):
        super().__init__()
        self.replies = list(replies)
        self.calls = []

    async def generate_structured(self, messages, schema, **kwargs):
        prompt = "\n".join(m.content for m in messages)
        self.calls.append((schema, kwargs, prompt))
        if schema is LeakVerdict:
            return LeakVerdict(answer_revealed=False, reason="")
        return self.replies.pop(0)


def use(provider):
    return patch("app.services.llm.factory.LLMFactory.get_provider", return_value=provider)


def required_and_order(model):
    schema = anthropic.transform_schema(model)
    return list(schema["properties"]), schema.get("required", [])


# The billing fields every model route takes (billing scope, PR #88).
IDS = {"user_id": "u1", "project_id": "p1"}

# ---------------------------------------------------------------- practice tutor

PROBLEM = "A bag holds 3 red and 5 blue marbles. Two are drawn without replacement. Find P(both red)."


def practice_request(**over):
    base = dict(
        problem=PROBLEM,
        steps=[
            PracticeStep(question="How many marbles are in the bag?", answer="8", acceptable_answers=["eight"], hints=["a", "b", "c"]),
            PracticeStep(question="What is P(both red)?", answer="0.1071", acceptable_answers=["3/28"], hints=["a", "b", "c"]),
        ],
        step_index=1,
        working="first draw 3/8 then 3/7",
        attempts=[],
        hints_shown=[],
        rung_allowed=1,
        move="ladder",
        final_allowed=False,
        ask_what_is_unclear=False,
        claims=[],
    )
    base.update(over)
    return PracticeTutorRequest(**IDS, **base)


def practice_reply_v2(text="Which draw changes what is left in the bag?"):
    return PracticeTutorReplyV2(
        reply=text, rung_used=1, mistake=TutorMistake(located=True, where="second draw", kind="execution"), reveals_answer=False
    )


def system_of(messages):
    return next(m.content for m in messages if m.role == "system")


def test_practice_v2_schema_has_no_analysis_and_keeps_the_fields_the_evals_read():
    order, required = required_and_order(PracticeTutorReplyV2)
    assert "analysis" not in order and "analysis" not in required
    assert {"reply", "rung_used", "mistake", "reveals_answer"} <= set(order)
    assert order[0] == "reply"


@pytest.mark.asyncio
async def test_practice_asks_for_the_v2_schema_and_returns_the_v1_shape():
    provider = Scripted([practice_reply_v2()])
    with use(provider):
        out = await tutor_reply(practice_request())
    assert provider.calls[0][0] is PracticeTutorReplyV2
    assert isinstance(out, PracticeTutorReply)
    assert out.analysis == "" and out.rung_used == 1 and out.mistake.kind == "execution"
    assert out.claimed_rung == 1 and out.rejected_drafts == [] and out.reveals_answer is False


@pytest.mark.asyncio
async def test_practice_copes_with_a_reply_that_still_carries_analysis():
    full = PracticeTutorReply(
        analysis="notes", reply="Which draw changes the bag?", rung_used=1,
        mistake=TutorMistake(located=False, where="", kind=None), reveals_answer=False,
    )
    with use(Scripted([full])):
        out = await tutor_reply(practice_request())
    assert out.analysis == ""


def test_practice_authored_solution_rule_sits_outside_the_data_tag():
    prompt = build_messages(practice_request())[1].content
    block = re.search(r"<authored_solution>.*?</authored_solution>", prompt, re.S).group(0)
    assert "Never state" not in block and "hint at" not in block and "checking only" not in block
    assert block.splitlines()[1].startswith("Step 1:")
    before = prompt[: prompt.index("<authored_solution>")]
    assert "for checking the student's work only" in before
    assert "calculator" in before
    for answer in ("0.1071", "3/28", "eight"):
        assert answer not in prompt.replace(block, "")


# ---------------------------------------------------------------- reader tutor

PASSAGE = (
    "A hash function maps a key to a bucket index. Two keys that land in the same bucket collide, "
    "and a table resolves the collision by chaining the entries in a list."
)
CLAIMS = [ReaderClaim(text="A collision is two keys that map to the same bucket.", quote="Two keys that land in the same bucket collide", page=4)]


def reader_request(**over):
    base = dict(passage=PASSAGE, chunk_id="chunk-1", student_take="I think it says a table needs a way to deal with keys that share a spot.", rung=1, claims=CLAIMS)
    base.update(over)
    return ReaderTutorRequest(**IDS, **base)


def check_request(**over):
    return reader_request(turn="check", check_question="What is a collision?", student_answer="Two keys in one bucket.", **over)


def test_reader_v2_schemas_have_no_analysis_and_no_word_counts():
    for model in (ReaderTutorReplyV2, ReaderCheckReplyV2, RecallGradeResultV2):
        order, required = required_and_order(model)
        assert "analysis" not in order and "analysis" not in required, model
    for model in (ReaderTutorReplyV2, ReaderCheckReplyV2):
        text = str(anthropic.transform_schema(model))
        assert not re.search(r"\d+ words", text), model


@pytest.mark.asyncio
async def test_reader_explain_check_and_restate_use_v2_schemas():
    explain = Scripted([ReaderTutorReplyV2(reply="The passage names the idea.", check_question="What is a collision?", reveals_answer=False)])
    with use(explain):
        out = await reader_reply(reader_request(claims=[]))
    assert explain.calls[0][0] is ReaderTutorReplyV2
    assert isinstance(out, ReaderTutorReply) and out.analysis == "" and out.check_question == "What is a collision?"

    check = Scripted([ReaderCheckReplyV2(verdict="right", reply="That holds the idea.", follow_up_question="", reveals_answer=False)])
    with use(check):
        out = await reader_reply(check_request(claims=[]))
    assert check.calls[0][0] is ReaderCheckReplyV2
    assert isinstance(out, ReaderCheckReply) and out.verdict == "right"

    restate = Scripted([ReaderTutorReplyV2(reply="Keys go to buckets.", check_question="What is a collision?", reveals_answer=False)])
    with use(restate):
        out = await reader_reply(reader_request(turn="restate", claims=[]))
    assert restate.calls[0][0] is ReaderTutorReplyV2 and out.analysis == ""


# ---------------------------------------------------------------- recall grader

RECALL_CLAIMS = [
    RecallClaim(id="cl-1", concept_name="Collision", text="A collision is two keys that map to the same bucket.", quote="Two keys that land in the same bucket collide", page=4),
]
ANSWER = "A hash table sends each key to a bucket. When two keys land in the same bucket they collide, and the table keeps a list."


def recall_request():
    return RecallGradeRequest(**IDS, prompt="Explain how a hash table handles keys that share a bucket.", claims=RECALL_CLAIMS, answer=ANSWER)


def test_recall_min_confidence_is_untouched():
    assert recall_grader.MIN_CONFIDENCE == 0.8


@pytest.mark.asyncio
async def test_recall_asks_for_the_v2_schema():
    provider = Scripted([
        RecallGradeResultV2(
            confidence=0.9,
            verdicts=[ClaimVerdict(claim_id="cl-1", verdict="covered", student_quote="two keys land in the same bucket they collide")],
        )
    ])
    with use(provider):
        out = await recall_grader.grade_recall(recall_request())
    assert provider.calls[0][0] is RecallGradeResultV2
    assert isinstance(out, RecallGradeResult) and out.status == "graded"
    assert out.verdicts[0].verdict == "covered" and out.analysis == ""
