"""The tutor's tool loop, over every provider, with the vendor faked.

`Generations.start_with_tools` asks, runs the calls the model made, sends the
results back and asks again. These run that loop end to end for each provider
-- a call, its result, then an answer that uses it -- with the same streams
the provider tests use (see `llms/providers/__tests__`), and check the second
request carried the result in that provider's own form.
"""

import asyncio
import json
from datetime import datetime, timezone
from types import ModuleType
from typing import Any, Callable

import pytest

from llms.providers import anthropic, google, openai, openrouter
from llms.providers.__tests__ import anthropic_tools, gemini_tools, openai_tools, openrouter_tools
from llms.providers.__tests__.fakes import WEATHER, Vendor, install
from llms.providers.anthropic import AnthropicProvider
from llms.providers.google import GoogleProvider
from llms.providers.openai import OpenAIProvider
from llms.providers.openrouter import OpenRouterProvider
from llms.tutor.llm import Tutor
from llms.tutor.generation import AnswerRecord
from llms.tutor.generations import Generations
from llms.tutor.tutor import ChatMessage


def has_anthropic_result(request: dict[str, Any]) -> bool:
    """The turn's blocks, then the result as a `tool_result` block. (The
    tutor asks for prefix caching, so the call's block also carries the
    cache mark.)"""
    call_message, result_message = request["messages"][-2:]
    [result] = result_message["content"]
    call = call_message["content"][-1]
    return (
        (call["type"], call["id"], call["input"]) == ("tool_use", "toolu_01", {"city": "Paris"})
        and result["tool_use_id"] == "toolu_01"
        and result["content"][0]["text"] == "sunny in Paris"
    )


def has_openai_result(request: dict[str, Any]) -> bool:
    """The turn's items, then the result as a `function_call_output`."""
    call_message, result_message = request["input"][-2:]
    return call_message == openai_tools.CALL and result_message == {
        "type": "function_call_output",
        "call_id": "call_3eec",
        "output": "sunny in Paris",
    }


def has_gemini_result(request: dict[str, Any]) -> bool:
    """The model's signed call, then the result as a `function_response`."""
    call_message, result_message = request["contents"][-2:]
    [call] = [part for part in call_message.parts if part.function_call]
    [part] = result_message.parts
    return (
        call.thought_signature == gemini_tools.SIGNATURE
        and part.function_response.name == "weather"
        and part.function_response.response == {"output": "sunny in Paris"}
    )


def has_openrouter_result(request: dict[str, Any]) -> bool:
    """`tool_calls` and the reasoning, then the result as a `tool` message."""
    call_message, result_message = request["messages"][-2:]
    return (
        call_message["tool_calls"][0]["id"] == "call_8a07"
        and bool(call_message["reasoning_details"])
        and result_message["content"] == "sunny in Paris"
    )


CASES = {
    "anthropic": (anthropic, AnthropicProvider, anthropic_tools, anthropic_tools.THINKS_THEN_CALLS, has_anthropic_result),
    "openai": (openai, OpenAIProvider, openai_tools, openai_tools.ONE_CALL, has_openai_result),
    "gemini": (google, GoogleProvider, gemini_tools, gemini_tools.SIGNED_CALL, has_gemini_result),
    "openrouter": (openrouter, OpenRouterProvider, openrouter_tools, openrouter_tools.KIMI_CALLS, has_openrouter_result),
}
"""Per provider: its module, its class, its tests (for `MODEL` and `ANSWER`),
the stream in which the model calls `weather` for Paris, and how to tell the
follow-up request carried the result."""


@pytest.mark.parametrize("name", CASES)
async def test_a_call_is_run_and_its_result_answered(monkeypatch, name):
    module, Provider, script, calls, has_result = CASES[name]
    install(monkeypatch, module, vendor := Vendor(calls, script.ANSWER))
    result = await _run(Tutor(model=script.MODEL, providers=(Provider(),), fallback=None))

    assert result.failure is None
    assert result.text.endswith(_text(script.ANSWER, module))
    [tool] = [part for part in result.parts or [] if part["type"] == "tool"]
    assert (tool["name"], tool["input"]) == ("weather", {"city": "Paris"})
    assert tool["result"]["text"] == "sunny in Paris"
    assert len(vendor.requests) == 2
    assert has_result(vendor.last)


@pytest.mark.parametrize("name", CASES)
async def test_a_tool_that_has_to_wait_is_awaited_and_its_result_answered(monkeypatch, name):
    """A server tool may be a coroutine -- one bound to its question, like the
    workspace reads in `workspace.py` -- and the loop waits for it."""
    module, Provider, script, calls, has_result = CASES[name]
    install(monkeypatch, module, vendor := Vendor(calls, script.ANSWER))
    inputs: list[dict[str, Any]] = []

    async def weather(tool_input: dict[str, Any]) -> dict[str, Any]:
        await asyncio.sleep(0)
        inputs.append(tool_input)
        return {"ok": True, "text": f"sunny in {tool_input['city']}"}

    result = await _run(
        Tutor(model=script.MODEL, providers=(Provider(),), fallback=None), {"weather": weather}
    )

    assert result.failure is None
    assert inputs == [{"city": "Paris"}]
    assert has_result(vendor.last)


async def _run(tutor: Tutor, server: dict[str, Any] | None = None) -> AnswerRecord:
    outcome: asyncio.Future[AnswerRecord] = asyncio.get_running_loop().create_future()

    async def record(result: AnswerRecord) -> None:
        outcome.set_result(result)

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    Generations(tutor, now=lambda: datetime.now(timezone.utc)).start_with_tools(
        [ChatMessage(role="user", text="Weather in Paris?")],
        record,
        None,
        None,
        [WEATHER],
        server or {"weather": lambda input: {"ok": True, "text": f"sunny in {input['city']}"}},
        pictures,
    )
    return await asyncio.wait_for(outcome, 5)


def _text(chunks: list[Any], module: ModuleType) -> str:
    text_of: Callable[[Any], str | None] = module.delta_content_from_chunk
    return "".join(filter(None, map(text_of, chunks)))


# -- a browser call the server prepares ------------------------------------------------


async def _run_prepared_call(
    monkeypatch: pytest.MonkeyPatch, preparer: Any, browser: dict[str, Any] | None = None
) -> tuple[AnswerRecord, list[dict[str, Any]], Vendor]:
    """`weather` as a browser tool with `preparer` for it: what finished,
    the tool events the stream said, and the vendor. `browser`, if given, is
    what the browser answers once it is asked."""
    install(monkeypatch, anthropic, vendor := Vendor(anthropic_tools.THINKS_THEN_CALLS, anthropic_tools.ANSWER))
    outcome: asyncio.Future[AnswerRecord] = asyncio.get_running_loop().create_future()

    async def record(result: AnswerRecord) -> None:
        outcome.set_result(result)

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations = Generations(
        Tutor(model=anthropic_tools.MODEL, providers=(AnthropicProvider(),), fallback=None),
        now=lambda: datetime.now(timezone.utc),
    )
    token = generations.start_with_tools(
        [ChatMessage(role="user", text="Weather in Paris?")],
        record,
        None,
        None,
        [WEATHER],
        {},
        pictures,
        {"weather": preparer},
    )
    generation = generations.claim(token)
    assert generation is not None
    if browser is not None:
        while not generation.pending_calls:
            await asyncio.sleep(0.01)
        [call] = generation.pending_calls
        assert generation.deliver_result(call, browser)
    answer = await asyncio.wait_for(outcome, 5)
    events = [piece for piece in generation.pieces if isinstance(piece, dict)]
    return answer, events, vendor


async def test_a_browser_call_is_sent_what_the_server_adds_and_recorded_as_the_model_made_it(monkeypatch):
    async def preparer(tool_input: dict[str, Any]) -> dict[str, Any]:
        return {"input": {**tool_input, "forecast": [1, 2, 3]}}

    result, events, vendor = await _run_prepared_call(
        monkeypatch, preparer, {"ok": True, "text": "sunny in Paris"}
    )

    [call_event] = [event for event in events if event["type"] == "tool"]
    assert (call_event["input"], call_event["client"]) == ({"city": "Paris", "forecast": [1, 2, 3]}, True)
    [tool] = [part for part in result.parts or [] if part["type"] == "tool"]
    assert tool["input"] == {"city": "Paris"}
    assert has_anthropic_result(vendor.last)


async def test_a_browser_call_the_server_can_answer_never_reaches_the_browser(monkeypatch):
    async def preparer(tool_input: dict[str, Any]) -> dict[str, Any]:
        return {"result": {"ok": True, "text": f"sunny in {tool_input['city']}"}}

    result, events, vendor = await _run_prepared_call(monkeypatch, preparer)

    [call_event] = [event for event in events if event["type"] == "tool"]
    assert call_event["client"] is False
    [answer] = [event for event in events if event["type"] == "tool_result"]
    assert (answer["ok"], answer["text"]) == (True, "sunny in Paris")
    assert result.failure is None
    assert has_anthropic_result(vendor.last)


async def test_a_preparation_that_fails_answers_the_call_as_failed(monkeypatch):
    async def preparer(tool_input: dict[str, Any]) -> dict[str, Any]:
        raise RuntimeError("no forecast")

    result, events, _ = await _run_prepared_call(monkeypatch, preparer)

    [answer] = [event for event in events if event["type"] == "tool_result"]
    assert answer["ok"] is False
    assert "no forecast" in answer["text"]
    assert result.failure is None


async def test_a_browser_result_is_finished_on_the_server_before_the_model_hears_it(monkeypatch):
    async def finish(result: dict[str, Any]) -> dict[str, Any]:
        return {**result, "text": result["text"] + " (kept)", "data": {"kept": ["a"]}}

    async def preparer(tool_input: dict[str, Any]) -> dict[str, Any]:
        return {"input": tool_input, "finish": finish}

    answer_record, events, vendor = await _run_prepared_call(
        monkeypatch, preparer, {"ok": True, "text": "sunny", "data": {"written": {"a": "big"}}}
    )

    [answer] = [event for event in events if event["type"] == "tool_result"]
    assert (answer["text"], answer["data"]) == ("sunny (kept)", {"kept": ["a"]})
    [tool] = [part for part in answer_record.parts or [] if part["type"] == "tool"]
    assert tool["result"]["data"] == {"kept": ["a"]}
    assert "sunny (kept)" in json.dumps(vendor.last)


async def test_a_finish_that_fails_still_tells_the_model_what_the_browser_said(monkeypatch):
    async def finish(result: dict[str, Any]) -> dict[str, Any]:
        raise RuntimeError("disk full")

    async def preparer(tool_input: dict[str, Any]) -> dict[str, Any]:
        return {"input": tool_input, "finish": finish}

    _, events, _ = await _run_prepared_call(monkeypatch, preparer, {"ok": True, "text": "sunny"})

    [answer] = [event for event in events if event["type"] == "tool_result"]
    assert answer["ok"] is True
    assert answer["text"] == "sunny\n(Its results could not all be kept: disk full.)"
