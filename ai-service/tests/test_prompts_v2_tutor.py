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
from app.services.llm.schemas import PRACTICE_REPORT_TOOL
from app.services.tutor.practice import build_messages, tutor_reply
from tests.test_tutor_practice import Scripted as PracticeScripted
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


def system_of(messages):
    return next(m.content for m in messages if m.role == "system")


@pytest.mark.asyncio
async def test_practice_streams_its_reply_with_the_report_tool_and_returns_the_v1_shape():
    provider = PracticeScripted([PracticeTutorReply(
        reply="Which draw changes what is left in the bag?", rung_used=1,
        mistake=TutorMistake(located=True, where="second draw", kind="execution"), reveals_answer=False,
    )])
    with use(provider):
        out = await tutor_reply(practice_request())
    assert [t["name"] for t in provider.calls[0][1]["tools"]] == [PRACTICE_REPORT_TOOL]
    assert isinstance(out, PracticeTutorReply)
    assert out.rung_used == 1 and out.mistake.kind == "execution"
    assert out.claimed_rung == 1 and out.rejected_drafts == [] and out.reveals_answer is False


def test_the_authored_answers_are_only_inside_their_data_tag():
    prompt = build_messages(practice_request())[1].content
    block = re.search(r"<authored_solution>.*?</authored_solution>", prompt, re.S).group(0)
    for answer in ("0.1071", "3/28", "eight"):
        assert answer in block and answer not in prompt.replace(block, "")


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
