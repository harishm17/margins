"""Ask: one frozen system prompt, the per-turn situation in the last user message."""
from __future__ import annotations

import datetime as dt

from app.services import chat as chat_service
from app.services.llm.base import AnswerDone, AnswerText
from tests.test_chat import RoutingProvider, ScriptedProvider, answer_script, ask, chunk, route_of, usage

INTENTS = ("lookup", "logistics", "understand", "solve", "check_answer", "other")


def ok_provider():
    return ScriptedProvider([AnswerText(text="x"), AnswerDone(text="x", citations=[], stop_reason="end_turn", usage=usage())])


class TestFrozenSystem:
    async def test_the_system_is_identical_for_every_intent_and_state(self):
        systems = set()
        for intent in INTENTS:
            for tutor in (chat_service.TutorParams(), chat_service.TutorParams(rung=3, ask_what_is_unclear=True)):
                provider = RoutingProvider(scripts=[answer_script("Fine.")] * 2)
                await ask(provider, route_of(intent, concepts=["Heaps"]), tutor)
                systems.add(provider.calls[0]["system"])
        assert len(systems) == 1
        system = systems.pop()
        assert system == chat_service.FROZEN_SYSTEM_PROMPT

class TestSituationInTheUserTurn:

    async def test_lookup_and_logistics_get_a_situation_too(self):
        for intent in ("lookup", "logistics"):
            provider = RoutingProvider(scripts=[answer_script("Mon.")])
            await ask(provider, route_of(intent))
            asked = provider.calls[0]["question"]
            assert f"Intent: {intent}." in asked and "<situation>" in asked
            assert asked.startswith("<student_message>")

    async def test_solve_carries_rung_and_final(self, monkeypatch):
        async def clear(*a, **k):
            return None

        monkeypatch.setattr(chat_service, "ask_leak_reason", clear)
        provider = RoutingProvider(scripts=[answer_script("Which rule?")])
        await ask(provider, route_of("solve"), chat_service.TutorParams(rung=2))
        asked = provider.calls[0]["question"]
        assert "Rung allowed: 2." in asked and chat_service.FINAL_HELD in asked and chat_service.SOLVE_RUNGS[2] in asked

class TestExcerptOrder:
    def chunks(self):
        early, late = dt.datetime(2026, 1, 1), dt.datetime(2026, 2, 1)
        def make(cid, uploaded, material, index):
            c = chunk(cid, material=material)
            c.update(material_uploaded_at=uploaded, chunk_index=index)
            return c
        # similarity order: late file first, then a later chunk of the early file, then its first chunk
        return [make("c", late, "m2", 0), make("b", early, "m1", 5), make("a", early, "m1", 1)]

    async def test_it_sorts_by_upload_then_chunk_index(self):
        provider = RoutingProvider(scripts=[answer_script("Fine.")])
        await ask(provider, route_of("lookup"), chunks=self.chunks())
        assert [e.ref for e in provider.calls[0]["excerpts"]] == ["chunk:a", "chunk:b", "chunk:c"]

