"""Yes-or-no questions answered with probabilities (`llms/deciders.py`).

A decision model is asked over HTTP, TypeSafe's endpoint or OpenRouter's,
with every question as a `noul`; a chat model through the providers, for
JSON. Both answer with each question's probability of yes, and leave out
what they did not answer. The setting picks one, and says so when it can't.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncIterator, Sequence

import httpx
import pytest

from llms import deciders
from llms.deciders import ChatDecider, DecisionError, DecisionsDecider, Judgment, Question, Several
from llms.providers.base import GetTextStream, Provider

QUESTIONS = {
    "q0": Question("The tutor needs the board's picture.", true="It asks about the drawing.", false="It does not."),
    "q1": Question("The tutor needs notes.md."),
}
STATE = {"the student's latest message": "is my graph right?"}


def _decisions(reply: Any, status: int = 200, seen: list[httpx.Request] | None = None) -> httpx.AsyncClient:
    """A client whose every POST is answered with `reply`, keeping what it was sent."""

    def answer(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(status, json=reply)

    return httpx.AsyncClient(transport=httpx.MockTransport(answer))


async def test_a_decision_model_is_sent_each_question_as_a_noul_and_answers_with_probabilities():
    seen: list[httpx.Request] = []
    reply = {
        "model": "jev-1.14.0",
        "answers": {
            "q0": {"type": "noul", "noul": 0.93},
            "q1": {"type": "refusal"},
        },
        "usage": {"input_tokens": 300, "output_tokens": 40, "cost": 0.0000126},
    }
    decider = DecisionsDecider(
        name="jev", model="jev-1.14.0", url=deciders.TYPESAFE_URL, key="k", client=_decisions(reply, seen=seen)
    )
    judgment = await decider.judge(STATE, QUESTIONS)

    assert judgment.probabilities == {"q0": 0.93}, "a refusal is not answered, which is not no"
    assert judgment.model == "jev-1.14.0" and judgment.cost == pytest.approx(0.0000126)
    [request] = seen
    assert str(request.url) == deciders.TYPESAFE_URL
    assert request.headers["authorization"] == "Bearer k"
    assert json.loads(request.content) == {
        "model": "jev-1.14.0",
        "state": STATE,
        "questions": {
            "q0": {
                "type": "noul",
                "instructions": "The tutor needs the board's picture.",
                "criteria": {"true": "It asks about the drawing.", "false": "It does not."},
            },
            "q1": {"type": "noul", "instructions": "The tutor needs notes.md."},
        },
    }


async def test_a_refused_request_or_a_strange_answer_is_a_decision_error():
    refused = DecisionsDecider(
        name="jev", model="m", url="https://x.example.edu", key="k",
        client=_decisions({"error": {"code": 402, "message": "Insufficient credits"}}, status=402),
    )
    with pytest.raises(DecisionError, match="402: Insufficient credits"):
        await refused.judge(STATE, QUESTIONS)

    # TypeSafe says it in its own shape, as it answered a request without a key.
    no_key = DecisionsDecider(
        name="jev", model="m", url=deciders.TYPESAFE_URL, key="",
        client=_decisions(
            {"detail": {"error_type": "authentication_error", "message": "Must supply an API key!"}}, status=403
        ),
    )
    with pytest.raises(DecisionError, match="jev: 403: Must supply an API key!"):
        await no_key.judge(STATE, QUESTIONS)

    strange = DecisionsDecider(name="jev", model="m", url="https://x.example.edu", key="k", client=_decisions({"no": "answers"}))
    with pytest.raises(DecisionError, match="no answers"):
        await strange.judge(STATE, QUESTIONS)

    out_of_range = DecisionsDecider(
        name="jev", model="m", url="https://x.example.edu", key="k",
        client=_decisions({"answers": {"q0": {"type": "noul", "noul": 1.7}, "q1": {"type": "choice", "choice": "a"}}}),
    )
    assert (await out_of_range.judge(STATE, QUESTIONS)).probabilities == {"q0": 1.0}


async def test_no_questions_are_answered_without_asking():
    decider = DecisionsDecider(name="jev", model="m", url="https://x.example.edu", key="k", client=_decisions({}, status=500))
    assert (await decider.judge(STATE, {})).probabilities == {}


class _Chat(Provider):
    """A provider that serves `model`, answering every request with `reply`."""

    def __init__(self, model: str, reply: str) -> None:
        self.model = model
        self.reply = reply
        self.requests: list[Any] = []

    def serves(self, model: str) -> bool:
        return model == self.model

    async def try_prepare_text_stream(self, request: Any) -> GetTextStream | None:
        if request.model != self.model:
            return None
        self.requests.append(request)
        reply = self.reply

        async def produce(_: Any) -> AsyncIterator[str]:
            async def stream() -> AsyncIterator[str]:
                yield reply

            return stream()

        async def start():
            return Provider.TextStream.FromChunks(
                request, raw_chunk_producer=produce, delta_content_from_chunk=lambda chunk: chunk or None
            )

        return start


async def test_a_chat_model_is_asked_for_the_probabilities_as_json_thinking_as_little_as_it_can():
    provider = _Chat("claude-haiku-5-5", 'Here:\n```json\n{"q0": 0.8, "q1": "maybe", "q9": 1}\n```')
    decider = ChatDecider(name="claude-haiku-5-5", model="claude-haiku-5-5", providers=[provider])
    judgment = await decider.judge(STATE, QUESTIONS)

    assert judgment.probabilities == {"q0": 0.8}, "only the questions asked, and only numbers"
    [request] = provider.requests
    assert "is my graph right?" in request.messages[1]["content"]
    assert "The tutor needs notes.md." in request.messages[1]["content"]
    [metadata] = request.model_metadata
    assert metadata.thinking is False and metadata.max_tokens == deciders.CHAT_MOST_TOKENS

    unreadable = ChatDecider(name="x", model="claude-haiku-5-5", providers=[_Chat("claude-haiku-5-5", "Yes to both.")])
    with pytest.raises(DecisionError, match="no JSON object"):
        await unreadable.judge(STATE, QUESTIONS)


class _Fixed:
    """A decider that answers `probabilities`, or raises `error`."""

    def __init__(self, name: str, probabilities: dict[str, float] | None = None, error: Exception | None = None) -> None:
        self.name = name
        self.probabilities = probabilities or {}
        self.error = error

    async def judge(self, state: Any, questions: Any) -> Judgment:
        await asyncio.sleep(0)
        if self.error is not None:
            raise self.error
        return Judgment(probabilities=self.probabilities, model=self.name, cost=0.01)


async def test_several_deciders_are_asked_at_once_and_each_question_takes_the_highest():
    several = Several([_Fixed("a", {"q0": 0.2, "q1": 0.9}), _Fixed("b", {"q0": 0.6}), _Fixed("c", error=DecisionError("down"))])
    judgment = await several.judge(STATE, QUESTIONS)
    assert judgment.probabilities == {"q0": 0.6, "q1": 0.9}
    assert judgment.model == "a,b" and judgment.cost == pytest.approx(0.02)
    assert several.name == "a,b,c"
    assert isinstance(several.last["a"], Judgment) and several.last["c"] == "DecisionError: down"

    with pytest.raises(DecisionError, match="down"):
        await Several([_Fixed("c", error=DecisionError("down"))]).judge(STATE, QUESTIONS)


def _setting(setting: str, environ: dict[str, str], providers: Sequence[Provider] = ()) -> Any:
    return deciders.from_setting(setting, providers=providers, environ=environ)


def test_the_setting_names_the_decider_and_jev_comes_from_typesafe_when_its_key_is_set():
    assert _setting("", {}) is None and _setting("off", {}) is None

    direct = _setting("jev", {"TYPESAFE_API_KEY": "t", "OPENROUTER_API_KEY": "o"})
    assert (direct.url, direct.model, direct.key) == (deciders.TYPESAFE_URL, deciders.JEV, "t")
    routed = _setting("jev", {"OPENROUTER_API_KEY": "o"})
    assert (routed.url, routed.model, routed.key) == (deciders.OPENROUTER_DECISIONS_URL, deciders.JEV_ON_OPENROUTER, "o")
    with pytest.raises(DecisionError, match="TYPESAFE_API_KEY, or OPENROUTER_API_KEY"):
        _setting("jev", {})

    latest = _setting("jev:jev-latest", {"TYPESAFE_API_KEY": "t"})
    assert (latest.url, latest.model) == (deciders.TYPESAFE_URL, "jev-latest")
    clef = _setting("decisions:cloudflare/clef-flash", {"OPENROUTER_API_KEY": "o"})
    assert (clef.url, clef.model) == (deciders.OPENROUTER_DECISIONS_URL, "cloudflare/clef-flash")
    with pytest.raises(DecisionError, match="needs OPENROUTER_API_KEY"):
        _setting("decisions:cloudflare/clef-flash", {})

    chat = _setting("claude-haiku-5-5", {}, [_Chat("claude-haiku-5-5", "")])
    assert isinstance(chat, ChatDecider) and chat.model == "claude-haiku-5-5"
    with pytest.raises(DecisionError, match="no provider with a key serves gemini-3.5-flash-lite"):
        _setting("gemini-3.5-flash-lite", {}, [_Chat("claude-haiku-5-5", "")])

    both = _setting("jev, claude-haiku-5-5", {"TYPESAFE_API_KEY": "t"}, [_Chat("claude-haiku-5-5", "")])
    assert isinstance(both, Several) and both.name == "jev,claude-haiku-5-5"


async def test_openrouter_is_asked_for_providers_that_neither_keep_nor_train_on_what_they_are_sent():
    seen: list[httpx.Request] = []
    reply = {"model": "cloudflare/clef-flash", "answers": {"q0": {"type": "noul", "noul": 0.5}}}
    decider = DecisionsDecider(
        name=deciders.DEFAULT,
        model="cloudflare/clef-flash",
        url=deciders.OPENROUTER_DECISIONS_URL,
        key="k",
        client=_decisions(reply, seen=seen),
    )
    await decider.judge(STATE, QUESTIONS)
    [request] = seen
    assert json.loads(request.content)["provider"] == {"data_collection": "deny", "zdr": True}


def test_a_deployment_with_an_openrouter_key_and_no_setting_asks_openrouter_s_default(monkeypatch: pytest.MonkeyPatch):
    import mode
    from llms.tutor import deployed

    monkeypatch.setattr(mode, "test_mode", False)
    monkeypatch.setenv("OPENROUTER_API_KEY", "o")
    monkeypatch.delenv("TUTOR_PREFILL_MODEL", raising=False)
    chosen = deployed._prefill_settings().decider  # pyright: ignore[reportPrivateUsage]
    assert isinstance(chosen, DecisionsDecider) and chosen.name == deciders.DEFAULT
    assert (chosen.url, chosen.model) == (deciders.OPENROUTER_DECISIONS_URL, "cloudflare/clef-flash")

    monkeypatch.setenv("TUTOR_PREFILL_MODEL", "off")
    assert deployed._prefill_settings().decider is None, "off is off"  # pyright: ignore[reportPrivateUsage]
    monkeypatch.delenv("TUTOR_PREFILL_MODEL")
    monkeypatch.delenv("OPENROUTER_API_KEY")
    assert deployed._prefill_settings().decider is None, "no key, no default"  # pyright: ignore[reportPrivateUsage]
    monkeypatch.setenv("OPENROUTER_API_KEY", "o")
    monkeypatch.setattr(mode, "test_mode", True)
    assert deployed._prefill_settings().decider is None, "the test suite never asks a service"  # pyright: ignore[reportPrivateUsage]
