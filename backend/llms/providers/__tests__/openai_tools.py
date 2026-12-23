"""Tool use through OpenAI, as this package does it.

WITH TOOLS, THE RESPONSES API, not Chat Completions: asked for tools with any
reasoning effort but `none`, gpt-5.6 on Chat Completions answers 400,
"Function tools with reasoning_effort are not supported ... use
/v1/responses". A conversation without tools stays on Chat Completions,
exactly as before.

What is peculiar to the Responses API, each one a test below:

  * Tools are flat (`{"type": "function", "name": ...}`) and STRICT BY
    DEFAULT, which would refuse most of our schemas -- so `strict: False`.
  * The model's turn is a list of OUTPUT ITEMS -- reasoning, a message,
    `function_call`s -- each whole at its `response.output_item.done`. A
    call's `call_id` is what its result answers.
  * Nothing is stored at OpenAI (`store=False`), so the reasoning comes back
    encrypted and the items go back verbatim, as input, after the turn.
  * A result is a `function_call_output` item: text, or text and pictures as
    parts. There is no error flag; one that failed says so in its text.

The streams below are shaped like what `gpt-5.6-terra` sent when asked to
use a tool (ids and the encrypted reasoning shortened).
"""

from typing import Any

import pydantic
import pytest
from openai.types.chat import ChatCompletionChunk
from openai.types.responses import ResponseStreamEvent

from llms.providers import openai
from llms.providers.base import ToolCall
from llms.providers.openai import OpenAIProvider

from .fakes import PIXEL, WEATHER, Vendor, events, install, of_type, text_of

MODEL = "gpt-5.6-terra"
_EVENT = pydantic.TypeAdapter(ResponseStreamEvent)
_sequence = iter(range(1_000_000))


def event(type: str, **fields: Any) -> Any:
    return _EVENT.validate_python({"type": type, "sequence_number": next(_sequence), **fields})


def done(index: int, item: dict[str, Any]) -> Any:
    return event("response.output_item.done", output_index=index, item=item)


def says(index: int, text: str) -> Any:
    return event(
        "response.output_text.delta",
        item_id="msg_1",
        output_index=index,
        content_index=0,
        delta=text,
        logprobs=[],
    )


def completed(input_tokens: int, output_tokens: int) -> Any:
    return event(
        "response.completed",
        response={
            "id": "resp_1",
            "object": "response",
            "created_at": 0,
            "model": MODEL,
            "output": [],
            "parallel_tool_calls": True,
            "tool_choice": "auto",
            "tools": [],
            "usage": {
                "input_tokens": input_tokens,
                "input_tokens_details": {"cached_tokens": 0},
                "output_tokens": output_tokens,
                "output_tokens_details": {"reasoning_tokens": 0},
                "total_tokens": input_tokens + output_tokens,
            },
        },
    )


REASONING = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "gAAAAB-encrypted"}
MESSAGE = {
    "type": "message",
    "id": "msg_1",
    "role": "assistant",
    "status": "completed",
    "content": [{"type": "output_text", "text": "Let me check.", "annotations": []}],
}
CALL = {
    "type": "function_call",
    "id": "fc_1",
    "call_id": "call_3eec",
    "name": "weather",
    "arguments": '{"city":"Paris"}',
    "status": "completed",
}

ONE_CALL = [
    event("response.created", response={**completed(0, 0).response.model_dump(), "status": "in_progress"}),
    done(0, REASONING),
    says(1, "Let me "),
    says(1, "check."),
    done(1, MESSAGE),
    event("response.function_call_arguments.delta", item_id="fc_1", output_index=2, delta='{"city":'),
    event("response.function_call_arguments.delta", item_id="fc_1", output_index=2, delta='"Paris"}'),
    done(2, CALL),
    completed(60, 25),
]

ANSWER = [
    says(0, "It is sunny in Paris."),
    done(0, {**MESSAGE, "id": "msg_2", "content": [{"type": "output_text", "text": "It is sunny in Paris.", "annotations": []}]}),
    completed(90, 8),
]

ASKED = [
    {"role": "system", "content": "You are a tutor."},
    {"role": "user", "content": "Weather in Paris?"},
]


def marked(role: str, text: str) -> dict[str, Any]:
    """A message as it goes with a cache breakpoint at its end."""
    return {
        "role": role,
        "content": [{"type": "input_text", "text": text, "prompt_cache_breakpoint": {"mode": "explicit"}}],
    }


ASKED_AND_MARKED = [marked("system", "You are a tutor."), ASKED[1]]
"""`ASKED` as this API's items: the instructions end in a cache breakpoint."""


async def test_a_call_is_a_function_call_item(monkeypatch):
    install(monkeypatch, openai, vendor := Vendor(ONE_CALL))
    output = await events(
        OpenAIProvider(),
        messages=ASKED,
        model=MODEL,
        tools=(WEATHER,),
        model_metadata=[OpenAIProvider.ModelMetadata(reasoning_effort="low", max_completion_tokens=500)],
    )

    assert text_of(output) == "Let me check."  # text before the call still streams
    assert of_type(output, "tool_call") == [
        ToolCall(id="call_3eec", name="weather", input={"city": "Paris"})
    ]
    assert of_type(output, "usage")[0].input_tokens == 60
    assert vendor.endpoints == ["responses"]
    request = vendor.last
    assert request["tools"] == [
        {
            "type": "function",
            "name": "weather",
            "description": "The weather in a city, now.",
            "parameters": WEATHER.input_schema,
            "strict": False,
        }
    ]
    assert (request["store"], request["include"]) == (False, ["reasoning.encrypted_content"])
    assert (request["reasoning"], request["max_output_tokens"]) == ({"effort": "low"}, 500)
    assert request["input"] == ASKED_AND_MARKED


async def test_the_turn_carries_every_item_to_send_back(monkeypatch):
    install(monkeypatch, openai, Vendor(ONE_CALL))
    output = await events(OpenAIProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [turn] = of_type(output, "turn")
    assert turn == {
        "role": "assistant",
        "content": "Let me check.",
        "tool_calls": [
            {
                "id": "call_3eec",
                "type": "function",
                "function": {"name": "weather", "arguments": '{"city": "Paris"}'},
            }
        ],
        "openai_output": [REASONING, MESSAGE, CALL],
    }


async def test_the_items_go_back_verbatim_and_results_as_function_call_outputs(monkeypatch):
    install(monkeypatch, openai, vendor := Vendor(ONE_CALL, ANSWER))
    [turn] = of_type(
        await events(OpenAIProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )

    second = await events(
        OpenAIProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            turn,
            {
                "role": "tool",
                "tool_call_id": "call_3eec",
                "content": [{"type": "text", "text": "sunny, 21C"}],
            },
        ],
    )

    assert text_of(second) == "It is sunny in Paris."
    assert vendor.last["input"] == [
        *ASKED_AND_MARKED,
        REASONING,
        MESSAGE,
        CALL,
        {"type": "function_call_output", "call_id": "call_3eec", "output": "sunny, 21C"},
    ]


async def test_pictures_go_inside_the_result_and_failures_say_so(monkeypatch):
    install(monkeypatch, openai, vendor := Vendor(ANSWER))
    calls = [
        {"id": "call_a", "type": "function", "function": {"name": "weather", "arguments": '{"city": "Paris"}'}},
        {"id": "call_b", "type": "function", "function": {"name": "weather", "arguments": '{"city": "Atlantis"}'}},
    ]
    await events(
        OpenAIProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            # Another provider's turn: no items of this API's, so it is
            # rebuilt from `tool_calls`, and the other's record is ignored.
            {"role": "assistant", "content": "", "tool_calls": calls, "gemini_parts": [{"text": "x"}]},
            {
                "role": "tool",
                "tool_call_id": "call_a",
                "content": [
                    {"type": "text", "text": "sunny"},
                    {"type": "image_url", "image_url": {"url": PIXEL}},
                ],
            },
            {"role": "tool", "tool_call_id": "call_b", "content": "no such city", "is_error": True},
        ],
    )

    assert vendor.last["input"][2:] == [
        {"type": "function_call", "call_id": "call_a", "name": "weather", "arguments": '{"city": "Paris"}'},
        {"type": "function_call", "call_id": "call_b", "name": "weather", "arguments": '{"city": "Atlantis"}'},
        {
            "type": "function_call_output",
            "call_id": "call_a",
            "output": [
                {"type": "input_text", "text": "sunny"},
                {"type": "input_image", "image_url": PIXEL},
            ],
        },
        {"type": "function_call_output", "call_id": "call_b", "output": "ERROR: no such city"},
    ]


async def test_a_failed_response_ends_the_stream_in_an_error(monkeypatch):
    failure_event = event(
        "response.failed",
        response={
            **completed(0, 0).response.model_dump(),
            "status": "failed",
            "error": {"code": "server_error", "message": "something broke"},
        },
    )
    install(monkeypatch, openai, Vendor([says(0, "Hm"), failure_event]))
    output = await events(OpenAIProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [error] = of_type(output, "error")
    assert "something broke" in str(error)
    assert of_type(output, "turn") == []


async def test_without_tools_chat_completions_as_before(monkeypatch):
    """No tools offered and none used: Chat Completions, the messages exactly
    as given, and no tools argument at all."""
    answer = ChatCompletionChunk.model_validate(
        {
            "id": "c",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": MODEL,
            "choices": [{"index": 0, "delta": {"content": "Sunny."}, "finish_reason": "stop"}],
        }
    )
    install(monkeypatch, openai, vendor := Vendor([answer]))
    output = await events(OpenAIProvider(), messages=ASKED, model=MODEL)

    assert vendor.endpoints == ["chat.completions"]
    assert vendor.last["messages"] is ASKED
    assert "tools" not in vendor.last
    assert text_of(output) == "Sunny."
    assert of_type(output, "turn") == []


async def test_the_last_round_may_offer_no_tools_after_using_some(monkeypatch):
    """The tutor's last round offers none, so that it ends in words. The
    conversation still has calls in it, so it still goes to the Responses
    API -- where the reasoning it carries can go back."""
    install(monkeypatch, openai, vendor := Vendor(ONE_CALL, ANSWER))
    [turn] = of_type(
        await events(OpenAIProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )
    output = await events(
        OpenAIProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "call_3eec", "content": "sunny"}],
    )
    assert vendor.endpoints == ["responses", "responses"]
    assert "tools" not in vendor.last
    assert vendor.last["input"][-1] == {"type": "function_call_output", "call_id": "call_3eec", "output": "sunny"}
    assert text_of(output) == "It is sunny in Paris."
    assert of_type(output, "turn") == []


@pytest.mark.parametrize("choice", ["none", "avoid"])
async def test_the_last_round_may_declare_the_tools_and_allow_no_call(monkeypatch, choice):
    install(monkeypatch, openai, vendor := Vendor(ONE_CALL, ANSWER))
    [turn] = of_type(await events(OpenAIProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn")
    await events(
        OpenAIProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "call_3eec", "content": "sunny"}],
        tools=(WEATHER,),
        tool_choice=choice,
    )
    assert vendor.last["tools"] == vendor.requests[0]["tools"]
    assert vendor.last["tool_choice"] == "none"
    assert "tool_choice" not in vendor.requests[0]


async def test_breakpoints_go_where_the_next_question_repeats_this_one(monkeypatch):
    """gpt-5.6 caches only up to a breakpoint, and the API's own is after the
    question, which is not sent again as it was. So the instructions and the
    last two questions are marked: three, beside the API's own, of the four a
    request may write. The question being asked is not, nor any answer, and
    the marks stay where they are through the question's rounds."""
    install(monkeypatch, openai, vendor := Vendor(ONE_CALL, ANSWER))
    conversation = [
        {"role": "system", "content": "You are a tutor."},
        {"role": "system", "content": "Hint first."},
        *(
            line
            for number in (1, 2, 3)
            for line in ({"role": "user", "content": f"Question {number}"}, {"role": "assistant", "content": f"Answer {number}"})
        ),
        {"role": "user", "content": "Weather in Paris?"},
    ]
    [turn] = of_type(await events(OpenAIProvider(), messages=conversation, model=MODEL, tools=(WEATHER,)), "turn")
    result = {"role": "tool", "tool_call_id": "call_3eec", "content": "sunny"}
    await events(OpenAIProvider(), messages=[*conversation, turn, result], model=MODEL, tools=(WEATHER,))

    first, second = (request["input"] for request in vendor.requests)
    assert first == [
        conversation[0],
        marked("system", "Hint first."),
        *conversation[2:4],
        marked("user", "Question 2"),
        conversation[5],
        marked("user", "Question 3"),
        *conversation[7:],
    ]
    assert second[: len(first)] == first


async def test_a_model_that_caches_by_itself_is_told_nothing(monkeypatch):
    install(monkeypatch, openai, vendor := Vendor(ANSWER))
    await events(OpenAIProvider(), messages=ASKED, model="gpt-5.1", tools=(WEATHER,))
    assert vendor.last["input"] == ASKED
