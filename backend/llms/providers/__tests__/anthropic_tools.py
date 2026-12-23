"""Tool use through Anthropic's Messages API, as this package does it.

What is peculiar to this API, each one a test below:

  * The model's turn is a list of CONTENT BLOCKS -- thinking, text, tool_use
    -- streamed block by block; a call's input arrives as fragments of JSON
    (`input_json_delta`) and is whole at its block's `content_block_stop`.
  * With thinking on, the API refuses a conversation that lost any of the
    turn, so the blocks go back VERBATIM, thinking and its signature
    included (`anthropic_content` on the assistant message).
  * Every result after a turn goes in ONE user message of `tool_result`
    blocks, which can hold pictures, and has an `is_error` flag of its own.
"""

from typing import Any

import pydantic
from anthropic.types import RawMessageStreamEvent

from llms.providers import anthropic
from llms.providers.anthropic import AnthropicProvider
from llms.providers.base import ToolCall

from .fakes import PIXEL, WEATHER, Vendor, events, install, of_type, text_of

MODEL = "claude-sonnet-5"
_EVENT = pydantic.TypeAdapter(RawMessageStreamEvent)


def event(**fields: Any) -> Any:
    return _EVENT.validate_python(fields)


def started() -> Any:
    return event(
        type="message_start",
        message={
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": MODEL,
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {"input_tokens": 100, "output_tokens": 1},
        },
    )


def delta(index: int, **fields: Any) -> Any:
    return event(type="content_block_delta", index=index, delta=fields)


THINKS_THEN_CALLS = [
    started(),
    event(type="content_block_start", index=0, content_block={"type": "thinking", "thinking": "", "signature": ""}),
    delta(0, type="thinking_delta", thinking="They want the weather."),
    delta(0, type="signature_delta", signature="sig-abc"),
    event(type="content_block_stop", index=0),
    event(type="content_block_start", index=1, content_block={"type": "text", "text": ""}),
    delta(1, type="text_delta", text="Let me check."),
    event(type="content_block_stop", index=1),
    event(
        type="content_block_start",
        index=2,
        content_block={"type": "tool_use", "id": "toolu_01", "name": "weather", "input": {}},
    ),
    delta(2, type="input_json_delta", partial_json='{"city": "Pa'),
    delta(2, type="input_json_delta", partial_json='ris"}'),
    event(type="content_block_stop", index=2),
    event(type="message_delta", delta={"stop_reason": "tool_use", "stop_sequence": None}, usage={"output_tokens": 40}),
    event(type="message_stop"),
]

ANSWER = [
    started(),
    event(type="content_block_start", index=0, content_block={"type": "text", "text": ""}),
    delta(0, type="text_delta", text="Sunny."),
    event(type="content_block_stop", index=0),
    event(type="message_delta", delta={"stop_reason": "end_turn", "stop_sequence": None}, usage={"output_tokens": 3}),
    event(type="message_stop"),
]

ASKED = [
    {"role": "system", "content": "You are a tutor."},
    {"role": "user", "content": "Weather in Paris?"},
]


async def test_a_call_is_whole_at_the_end_of_its_block(monkeypatch):
    install(monkeypatch, anthropic, vendor := Vendor(THINKS_THEN_CALLS))
    output = await events(AnthropicProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    assert text_of(output) == "Let me check."
    assert of_type(output, "tool_call") == [
        ToolCall(id="toolu_01", name="weather", input={"city": "Paris"})
    ]
    assert vendor.last["tools"] == [
        {"name": "weather", "description": "The weather in a city, now.", "input_schema": WEATHER.input_schema}
    ]


async def test_the_turn_is_the_assistant_message_with_the_blocks_as_they_were(monkeypatch):
    install(monkeypatch, anthropic, Vendor(THINKS_THEN_CALLS))
    output = await events(AnthropicProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [turn] = of_type(output, "turn")
    assert turn == {
        "role": "assistant",
        "content": "Let me check.",
        "tool_calls": [
            {
                "id": "toolu_01",
                "type": "function",
                "function": {"name": "weather", "arguments": '{"city": "Paris"}'},
            }
        ],
        "anthropic_content": [
            {"type": "thinking", "thinking": "They want the weather.", "signature": "sig-abc"},
            {"type": "text", "text": "Let me check."},
            {"type": "tool_use", "id": "toolu_01", "name": "weather", "input": {"city": "Paris"}},
        ],
    }


async def test_results_go_back_in_one_user_message_of_blocks(monkeypatch):
    install(monkeypatch, anthropic, vendor := Vendor(THINKS_THEN_CALLS, ANSWER))
    [turn] = of_type(
        await events(AnthropicProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )

    second = await events(
        AnthropicProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            turn,
            {
                "role": "tool",
                "tool_call_id": "toolu_01",
                "content": [
                    {"type": "text", "text": "sunny"},
                    {"type": "image_url", "image_url": {"url": PIXEL}},
                ],
            },
            {"role": "tool", "tool_call_id": "toolu_02", "content": "no such city", "is_error": True},
        ],
    )

    assert text_of(second) == "Sunny."
    assert vendor.last["system"] == "You are a tutor."
    assert vendor.last["messages"] == [
        {"role": "user", "content": [{"type": "text", "text": "Weather in Paris?"}]},
        {"role": "assistant", "content": turn["anthropic_content"]},
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "toolu_01",
                    "content": [
                        {"type": "text", "text": "sunny"},
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": PIXEL.split(",", 1)[1],
                            },
                        },
                    ],
                },
                {
                    "type": "tool_result",
                    "tool_use_id": "toolu_02",
                    "content": [{"type": "text", "text": "no such city"}],
                    "is_error": True,
                },
            ],
        },
    ]


async def test_the_cache_mark_never_reaches_the_turn_the_caller_holds(monkeypatch):
    """With `cache_prefix`, the last block before the final message is marked
    for the cache, and in a tool round that block is the turn's own. The
    caller sends the same turn again next round; had the mark stayed on it,
    the marks would add up, and the API refuses more than four."""
    install(monkeypatch, anthropic, vendor := Vendor(THINKS_THEN_CALLS, ANSWER))
    [turn] = of_type(
        await events(AnthropicProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )

    await events(
        AnthropicProvider(),
        model=MODEL,
        tools=(WEATHER,),
        model_metadata=[AnthropicProvider.ModelMetadata(cache_prefix=True)],
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "toolu_01", "content": "sunny"}],
    )

    call_block = vendor.last["messages"][-2]["content"][-1]
    assert (call_block["type"], call_block["cache_control"]) == ("tool_use", {"type": "ephemeral"})
    assert all("cache_control" not in block for block in turn["anthropic_content"])


async def test_the_last_round_declares_the_tools_and_lets_the_model_call_none(monkeypatch):
    """The tutor's last round must end in words. Leaving the tools out is not
    how: the conversation holds `tool_use` blocks, which this API refuses in a
    request that declares no tools, and the tools open the cached prefix. So
    they stay, with `tool_choice: none`."""
    install(monkeypatch, anthropic, vendor := Vendor(THINKS_THEN_CALLS, ANSWER))
    [turn] = of_type(await events(AnthropicProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn")
    output = await events(
        AnthropicProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "toolu_01", "content": "sunny"}],
        tools=(WEATHER,),
        tool_choice="none",
    )
    assert vendor.last["tools"] == vendor.requests[0]["tools"]
    assert vendor.last["tool_choice"] == {"type": "none"}
    assert "tool_choice" not in vendor.requests[0]
    assert vendor.last["messages"][-1]["content"][0]["type"] == "tool_result"
    assert text_of(output) == "Sunny."
