"""Tool use through OpenRouter, which speaks OpenAI's Chat Completions.

What is peculiar to Chat Completions, each one a test below:

  * A call is STREAMED IN PIECES: the first delta of a call carries its `id`
    and `name`, the rest carry fragments of its arguments' JSON, all keyed by
    the call's `index`. Nothing is a whole call until the stream ends.
  * The model's message goes back as an assistant message with `tool_calls`
    (arguments as a JSON STRING), and each result as a `tool` message right
    after it -- every call answered, before anything else is said.
  * A `tool` message holds TEXT ONLY. A picture a tool returned goes in a user
    message after the last result, saying which call it came from.
  * There is no error flag on a result; one that failed says so in its text.

And what OpenRouter adds, from a real Kimi K3 stream (`moonshotai/kimi-k3`,
reasoning on), with the text shortened:

  * The model's reasoning streams as `reasoning_details`, a list of fragments
    keyed by `index`. OpenRouter asks for them back, WHOLE, on the assistant
    message that made the calls -- thinking models (Kimi's among them) lose
    their train of thought or refuse the conversation without them.
  * The finishing chunk can come TWICE, the second time with the usage, so a
    call cannot be taken as finished on `finish_reason`; it is finished when
    the stream is.
"""

from typing import Any

import pytest
from openai.types.chat import ChatCompletionChunk

from llms.providers import openrouter
from llms.providers.base import ToolCall
from llms.providers.openrouter import OpenRouterProvider

from .fakes import PIXEL, WEATHER, Vendor, events, install, of_type, text_of

MODEL = "moonshotai/kimi-k3"


def chunk(delta: dict[str, Any], finish: str | None = None, **extra: Any) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate(
        {
            "id": "gen-1",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": MODEL,
            "provider": "SomeHost",
            "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": finish}],
            **extra,
        }
    )


def thinks(text: str) -> ChatCompletionChunk:
    return chunk(
        {
            "content": "",
            "reasoning": text,
            "reasoning_details": [
                {"type": "reasoning.text", "text": text, "format": "unknown", "index": 0}
            ],
        }
    )


def call_starts(index: int, id: str, name: str) -> ChatCompletionChunk:
    return chunk(
        {
            "tool_calls": [
                {"index": index, "id": id, "type": "function", "function": {"name": name, "arguments": ""}}
            ]
        }
    )


def call_continues(index: int, arguments: str) -> ChatCompletionChunk:
    return chunk({"tool_calls": [{"index": index, "function": {"arguments": arguments}}]})


KIMI_CALLS = [
    thinks("The user wants"),
    thinks(" the weather."),
    thinks(" Call weather."),
    chunk({"content": "Let me check."}),
    call_starts(0, "call_8a07", "weather"),
    call_continues(0, ""),
    call_continues(0, '{"city": "'),
    call_continues(0, 'Paris"}'),
    chunk({"content": ""}, finish="tool_calls"),
    chunk(
        {"content": ""},
        finish="tool_calls",
        usage={"prompt_tokens": 174, "completion_tokens": 86, "total_tokens": 260},
    ),
]

ANSWER = [
    chunk({"content": "Sunny, 21C."}),
    chunk({"content": ""}, finish="stop", usage={"prompt_tokens": 200, "completion_tokens": 5, "total_tokens": 205}),
]

ASKED = [
    {"role": "system", "content": "You are a tutor."},
    {"role": "user", "content": "Weather in Paris?"},
]


async def test_a_call_streamed_in_pieces_arrives_whole_and_once(monkeypatch):
    install(monkeypatch, openrouter, vendor := Vendor(KIMI_CALLS))
    output = await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    assert text_of(output) == "Let me check."  # the reasoning is not the answer
    assert of_type(output, "tool_call") == [
        ToolCall(id="call_8a07", name="weather", input={"city": "Paris"})
    ]
    assert len(of_type(output, "turn")) == 1  # though the finish came twice
    assert vendor.endpoints == ["chat.completions"]
    assert vendor.last["tools"] == [
        {
            "type": "function",
            "function": {
                "name": "weather",
                "description": "The weather in a city, now.",
                "parameters": WEATHER.input_schema,
            },
        }
    ]


async def test_the_turn_is_the_assistant_message_with_the_reasoning_whole(monkeypatch):
    install(monkeypatch, openrouter, Vendor(KIMI_CALLS))
    output = await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [turn] = of_type(output, "turn")
    assert turn == {
        "role": "assistant",
        "content": "Let me check.",
        "tool_calls": [
            {
                "id": "call_8a07",
                "type": "function",
                "function": {"name": "weather", "arguments": '{"city": "Paris"}'},
            }
        ],
        "reasoning_details": [
            {
                "type": "reasoning.text",
                "text": "The user wants the weather. Call weather.",
                "format": "unknown",
                "index": 0,
            }
        ],
    }


async def test_results_go_back_as_tool_messages_after_the_call_and_its_reasoning(monkeypatch):
    install(monkeypatch, openrouter, vendor := Vendor(KIMI_CALLS, ANSWER))
    [turn] = of_type(
        await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )

    second = await events(
        OpenRouterProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            turn,
            {
                "role": "tool",
                "tool_call_id": "call_8a07",
                "content": [{"type": "text", "text": "sunny, 21C"}],
            },
        ],
    )

    assert text_of(second) == "Sunny, 21C."
    assert vendor.last["messages"] == [
        *ASKED,
        {
            "role": "assistant",
            "content": "Let me check.",
            "tool_calls": turn["tool_calls"],
            "reasoning_details": turn["reasoning_details"],
        },
        {"role": "tool", "tool_call_id": "call_8a07", "content": "sunny, 21C"},
    ]


async def test_pictures_follow_the_results_in_a_user_message(monkeypatch):
    """Two calls at once, the first returning a picture and the second
    failing: both results first, since nothing may come between the calls and
    their answers, then the picture, introduced by the call it belongs to."""
    two_calls = [
        call_starts(0, "call_a", "weather"),
        call_continues(0, '{"city": "Paris"}'),
        call_starts(1, "call_b", "weather"),
        call_continues(1, '{"city": "Atlantis"}'),
        chunk({}, finish="tool_calls"),
    ]
    install(monkeypatch, openrouter, vendor := Vendor(two_calls, ANSWER))
    first = await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))
    assert [call.id for call in of_type(first, "tool_call")] == ["call_a", "call_b"]
    [turn] = of_type(first, "turn")

    await events(
        OpenRouterProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            turn,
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

    outgoing = vendor.last["messages"][2:]
    assert outgoing == [
        # Content is null, not empty, when the model only called.
        {"role": "assistant", "content": None, "tool_calls": turn["tool_calls"]},
        {"role": "tool", "tool_call_id": "call_a", "content": "sunny"},
        {"role": "tool", "tool_call_id": "call_b", "content": "ERROR: no such city"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "The picture the call call_a returned:"},
                {"type": "image_url", "image_url": {"url": PIXEL}},
            ],
        },
    ]


async def test_other_providers_records_never_reach_this_api(monkeypatch):
    """An assistant message may carry another provider's own record of its
    turn; Chat Completions refuses fields it does not know, so none is sent."""
    install(monkeypatch, openrouter, vendor := Vendor(ANSWER))
    calls = [{"id": "toolu_1", "type": "function", "function": {"name": "weather", "arguments": "{}"}}]
    await events(
        OpenRouterProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            {
                "role": "assistant",
                "content": "",
                "tool_calls": calls,
                "anthropic_content": [{"type": "tool_use", "id": "toolu_1"}],
                "gemini_parts": [{"text": "x"}],
                "openai_output": [{"type": "function_call"}],
            },
            {"role": "tool", "tool_call_id": "toolu_1", "content": "ok"},
        ],
    )
    assert vendor.last["messages"][2] == {"role": "assistant", "content": None, "tool_calls": calls}


async def test_without_tools_nothing_changes(monkeypatch):
    """No tools offered and none used: the messages go exactly as given, and
    no `tools` argument is sent at all."""
    install(monkeypatch, openrouter, vendor := Vendor(ANSWER))
    output = await events(OpenRouterProvider(), messages=ASKED, model=MODEL)

    assert vendor.last["messages"] is ASKED
    assert "tools" not in vendor.last
    assert of_type(output, "turn") == [] and of_type(output, "tool_call") == []
    assert text_of(output) == "Sunny, 21C."


async def test_the_last_round_may_offer_no_tools_after_using_some(monkeypatch):
    """The tutor's last round offers none, so that it ends in words; the
    calls already made still go back in this API's shape."""
    install(monkeypatch, openrouter, vendor := Vendor(KIMI_CALLS, ANSWER))
    [turn] = of_type(
        await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )
    await events(
        OpenRouterProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "call_8a07", "content": "sunny"}],
    )
    assert "tools" not in vendor.last
    assert vendor.last["messages"][-1] == {"role": "tool", "tool_call_id": "call_8a07", "content": "sunny"}


async def test_a_call_streamed_without_an_id_is_given_one(monkeypatch):
    """Not every host behind OpenRouter names its calls; a call still needs an
    id for its result to answer, the same in the call and in the turn."""
    nameless = [
        chunk({"tool_calls": [{"index": 0, "type": "function", "function": {"name": "weather", "arguments": '{"city": "Oslo"}'}}]}),
        chunk({}, finish="tool_calls"),
    ]
    install(monkeypatch, openrouter, Vendor(nameless))
    output = await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [call] = of_type(output, "tool_call")
    [turn] = of_type(output, "turn")
    assert call.id and turn["tool_calls"][0]["id"] == call.id


@pytest.mark.parametrize("choice", ["none", "avoid"])
async def test_the_last_round_may_declare_the_tools_and_allow_no_call(monkeypatch, choice):
    install(monkeypatch, openrouter, vendor := Vendor(KIMI_CALLS, ANSWER))
    [turn] = of_type(await events(OpenRouterProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn")
    await events(
        OpenRouterProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "call_8a07", "content": "sunny"}],
        tools=(WEATHER,),
        tool_choice=choice,
    )
    assert vendor.last["tools"] == vendor.requests[0]["tools"]
    assert vendor.last["tool_choice"] == "none"
    assert "tool_choice" not in vendor.requests[0]


async def test_a_conversation_is_kept_with_one_host_and_named_to_no_other_provider(monkeypatch):
    """Each host behind OpenRouter has a cache of its own, so a conversation
    that moves pays full price for all of it again. `session_id` keeps it
    with one from its first request."""
    install(monkeypatch, openrouter, vendor := Vendor(ANSWER, ANSWER))
    metadata = [OpenRouterProvider.ModelMetadata(reasoning_effort="low")]
    await events(OpenRouterProvider(), messages=ASKED, model=MODEL, model_metadata=metadata, session="5f0c")
    assert vendor.last["extra_body"] == {"reasoning": {"effort": "low"}, "session_id": "5f0c"}
    await events(OpenRouterProvider(), messages=ASKED, model=MODEL)
    assert "extra_body" not in vendor.last
