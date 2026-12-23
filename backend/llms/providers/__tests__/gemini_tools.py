"""Tool use through Gemini (the google-genai SDK), as this package does it.

What is peculiar to this API, each one a test below:

  * Tools are FUNCTION DECLARATIONS, and each `Tool.input_schema` goes in
    `parameters_json_schema` exactly as written -- the other field,
    `parameters`, takes only an OpenAPI subset and would refuse some of ours.
  * A call arrives WHOLE, in one part, never in pieces. Current models give
    it an `id`; older ones did not, and then a call is answered by name.
  * Gemini 3 signs its reasoning: the part holding a call carries a
    `thought_signature`, and the request that answers the call is REFUSED
    unless the model's parts come back with their signatures, byte for byte.
    So the model's turn goes back as the parts it was, not rebuilt from them.
  * Results are `function_response` parts -- ONE user turn holding the answer
    to every call made -- with `{"output": ...}` or `{"error": ...}`, and
    pictures INSIDE the response as its own parts, referred to by name.

The stream below is shaped like what `gemini-3.8-flash` sent when asked to
use a tool (one chunk with the signed call, one empty closing part).
"""

import base64
from typing import Any

import pytest
from google.genai import types as genai

from llms.providers import google
from llms.providers.base import ToolCall
from llms.providers.google import GoogleProvider

from .fakes import PIXEL, WEATHER, Vendor, events, install, of_type, text_of

MODEL = "gemini-3.8-flash"
SIGNATURE = b"\x12\x0bsigned-by-gemini\x00\xff"


def chunk(*parts: dict[str, Any], finish: str | None = None, usage: dict | None = None) -> genai.GenerateContentResponse:
    return genai.GenerateContentResponse.model_validate(
        {
            "candidates": [
                {
                    "content": {"role": "model", "parts": list(parts)},
                    **({"finish_reason": finish} if finish else {}),
                }
            ],
            **({"usage_metadata": usage} if usage else {}),
        }
    )


SIGNED_CALL = [
    chunk({"text": "Let me "}),
    chunk({"text": "look."}),
    chunk(
        {
            "function_call": {"id": "call_7278104056921083131", "name": "weather", "args": {"city": "Paris"}},
            "thought_signature": SIGNATURE,
        }
    ),
    chunk({"text": ""}, finish="STOP", usage={"prompt_token_count": 90, "candidates_token_count": 12}),
]

ANSWER = [
    chunk({"text": "It is sunny "}),
    chunk({"text": "in Paris."}, finish="STOP"),
]

ASKED = [
    {"role": "system", "content": "You are a tutor."},
    {"role": "user", "content": "Weather in Paris?"},
]


def dumped(contents: Any) -> list[dict[str, Any]]:
    return [content.model_dump(exclude_none=True) for content in contents]


async def test_a_call_arrives_whole(monkeypatch):
    install(monkeypatch, google, vendor := Vendor(SIGNED_CALL))
    output = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    assert text_of(output) == "Let me look."
    assert of_type(output, "tool_call") == [
        ToolCall(id="call_7278104056921083131", name="weather", input={"city": "Paris"})
    ]
    config = vendor.last["config"]
    [tool_config] = config["tools"]
    [weather] = tool_config.function_declarations
    assert (weather.name, weather.description) == ("weather", "The weather in a city, now.")
    assert weather.parameters_json_schema == WEATHER.input_schema
    assert weather.parameters is None
    # Declarations only: the SDK must not try to run anything itself.
    assert config["automatic_function_calling"] == {"disable": True}


async def test_the_turn_keeps_the_models_own_parts(monkeypatch):
    install(monkeypatch, google, Vendor(SIGNED_CALL))
    output = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [turn] = of_type(output, "turn")
    assert turn["role"] == "assistant"
    assert turn["content"] == "Let me look."
    assert turn["tool_calls"] == [
        {
            "id": "call_7278104056921083131",
            "type": "function",
            "function": {"name": "weather", "arguments": '{"city": "Paris"}'},
        }
    ]
    # Streamed text is joined back into one part; the signed call is kept as
    # it came; the empty closing part carries nothing and is dropped.
    parts = [genai.Part.model_validate(part) for part in turn["gemini_parts"]]
    assert [part.text for part in parts] == ["Let me look.", None]
    assert parts[1].function_call is not None and parts[1].function_call.name == "weather"
    assert parts[1].thought_signature == SIGNATURE


async def test_the_follow_up_sends_the_signed_call_back_and_answers_it(monkeypatch):
    install(monkeypatch, google, vendor := Vendor(SIGNED_CALL, ANSWER))
    [turn] = of_type(
        await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )

    second = await events(
        GoogleProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[
            *ASKED,
            turn,
            {
                "role": "tool",
                "tool_call_id": "call_7278104056921083131",
                "content": [{"type": "text", "text": "sunny, 21C"}],
            },
        ],
    )

    assert text_of(second) == "It is sunny in Paris."
    assert vendor.last["config"]["system_instruction"] == "You are a tutor."
    assert dumped(vendor.last["contents"]) == [
        {"role": "user", "parts": [{"text": "Weather in Paris?"}]},
        {
            "role": "model",
            "parts": [
                {"text": "Let me look."},
                {
                    "function_call": {
                        "id": "call_7278104056921083131",
                        "name": "weather",
                        "args": {"city": "Paris"},
                    },
                    "thought_signature": SIGNATURE,
                },
            ],
        },
        {
            "role": "user",
            "parts": [
                {
                    "function_response": {
                        "id": "call_7278104056921083131",
                        "name": "weather",
                        "response": {"output": "sunny, 21C"},
                    }
                }
            ],
        },
    ]


async def test_a_signature_on_an_empty_part_is_kept(monkeypatch):
    """Sometimes the signature comes last, on a part with no text at all --
    which is still part of what has to go back."""
    install(monkeypatch, google, Vendor([chunk({"text": "Hello."}), chunk({"text": "", "thought_signature": SIGNATURE})]))
    output = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))

    [turn] = of_type(output, "turn")
    parts = [genai.Part.model_validate(part) for part in turn["gemini_parts"]]
    assert [(part.text, part.thought_signature) for part in parts] == [
        ("Hello.", None),
        ("", SIGNATURE),
    ]


async def test_every_answer_goes_in_one_turn_with_pictures_inside(monkeypatch):
    """Two calls in one turn, the second from a model that gave no ids: one
    user turn answers both, the first with its picture inside its response
    and the second as an error."""
    two_calls = [
        chunk(
            {"function_call": {"id": "call_a", "name": "weather", "args": {"city": "Paris"}}, "thought_signature": SIGNATURE},
            {"function_call": {"id": "call_b", "name": "weather", "args": {"city": "Atlantis"}}},
        ),
    ]
    install(monkeypatch, google, vendor := Vendor(two_calls, ANSWER))
    first = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))
    assert [call.id for call in of_type(first, "tool_call")] == ["call_a", "call_b"]
    [turn] = of_type(first, "turn")

    await events(
        GoogleProvider(),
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

    *_, answers = dumped(vendor.last["contents"])
    png = base64.b64decode(PIXEL.split(",", 1)[1])
    assert answers == {
        "role": "user",
        "parts": [
            {
                "function_response": {
                    "id": "call_a",
                    "name": "weather",
                    "response": {"output": "sunny", "pictures": [{"$ref": "call_a-1.png"}]},
                    "parts": [
                        {"inline_data": {"mime_type": "image/png", "data": png, "display_name": "call_a-1.png"}}
                    ],
                }
            },
            {
                "function_response": {
                    "id": "call_b",
                    "name": "weather",
                    "response": {"error": "no such city"},
                }
            },
        ],
    }


async def test_a_call_without_an_id_is_given_one_and_answered_by_name(monkeypatch):
    install(
        monkeypatch,
        google,
        vendor := Vendor(
            [chunk({"function_call": {"name": "weather", "args": {"city": "Oslo"}}})],
            ANSWER,
        ),
    )
    first = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))
    [call] = of_type(first, "tool_call")
    [turn] = of_type(first, "turn")
    assert call.id and call.name == "weather" and call.input == {"city": "Oslo"}

    await events(
        GoogleProvider(),
        model=MODEL,
        tools=(WEATHER,),
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": call.id, "content": "rain"}],
    )

    *_, model_turn, answers = dumped(vendor.last["contents"])
    assert model_turn["parts"] == [{"function_call": {"name": "weather", "args": {"city": "Oslo"}}}]
    assert answers["parts"] == [
        {"function_response": {"name": "weather", "response": {"output": "rain"}}}
    ]


async def test_thoughts_are_not_said(monkeypatch):
    install(
        monkeypatch,
        google,
        Vendor([chunk({"text": "Considering...", "thought": True}), chunk({"text": "Hi."})]),
    )
    output = await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,))
    assert text_of(output) == "Hi."
    [turn] = of_type(output, "turn")
    assert turn["content"] == "Hi."


async def test_without_tools_nothing_changes(monkeypatch):
    install(monkeypatch, google, vendor := Vendor(ANSWER))
    output = await events(GoogleProvider(), messages=ASKED, model=MODEL)

    assert "tools" not in (vendor.last["config"] or {})
    assert dumped(vendor.last["contents"]) == [
        {"role": "user", "parts": [{"text": "Weather in Paris?"}]}
    ]
    assert of_type(output, "turn") == [] and of_type(output, "tool_call") == []
    assert text_of(output) == "It is sunny in Paris."


async def test_the_last_round_may_offer_no_tools_after_using_some(monkeypatch):
    install(monkeypatch, google, vendor := Vendor(SIGNED_CALL, ANSWER))
    [turn] = of_type(
        await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn"
    )
    await events(
        GoogleProvider(),
        model=MODEL,
        messages=[
            *ASKED,
            turn,
            {"role": "tool", "tool_call_id": "call_7278104056921083131", "content": "sunny"},
        ],
    )
    assert "tools" not in vendor.last["config"]
    *_, answers = dumped(vendor.last["contents"])
    assert answers["parts"][0]["function_response"]["name"] == "weather"


@pytest.mark.parametrize("choice", ["none", "avoid"])
async def test_the_last_round_may_declare_the_tools_and_allow_no_call(monkeypatch, choice):
    install(monkeypatch, google, vendor := Vendor(SIGNED_CALL, ANSWER))
    [turn] = of_type(await events(GoogleProvider(), messages=ASKED, model=MODEL, tools=(WEATHER,)), "turn")
    await events(
        GoogleProvider(),
        model=MODEL,
        messages=[*ASKED, turn, {"role": "tool", "tool_call_id": "call_7278104056921083131", "content": "sunny"}],
        tools=(WEATHER,),
        tool_choice=choice,
    )
    assert vendor.last["config"]["tools"]
    assert vendor.last["config"]["tool_config"] == {"function_calling_config": {"mode": "NONE"}}
    assert "tool_config" not in vendor.requests[0]["config"]
