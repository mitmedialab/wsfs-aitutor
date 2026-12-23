"""`Usage.input_tokens` means the same on every provider: input read at full
price, without what the vendor's cache served (`base.uncached`)."""

from types import SimpleNamespace
from typing import Any, cast

from google.genai import types as genai_types
from openai.types.chat import ChatCompletionChunk
from openai.types.completion_usage import CompletionUsage, PromptTokensDetails

from llms.common import Usage
from llms.providers import anthropic, google, openai

from .anthropic_tools import event


def _counted(usage: Usage | None) -> Usage:
    assert usage is not None
    return usage


def test_cached_input_is_not_counted_twice():
    response = SimpleNamespace(
        type="response.completed",
        response=SimpleNamespace(usage=SimpleNamespace(input_tokens=1000, output_tokens=50, input_tokens_details=SimpleNamespace(cached_tokens=800))),
    )
    assert _counted(openai.usage_from_event(response)).input_tokens == 200
    chunk = ChatCompletionChunk(
        id="chunk-1",
        choices=[],
        created=0,
        model="stub",
        object="chat.completion.chunk",
        usage=CompletionUsage(
            prompt_tokens=1000, completion_tokens=5, total_tokens=1005, prompt_tokens_details=PromptTokensDetails(cached_tokens=900)
        ),
    )
    assert _counted(openai.usage_from_chunk(chunk)).input_tokens == 100  # OpenRouter reads usage this way too
    gemini = genai_types.GenerateContentResponse(
        usage_metadata=genai_types.GenerateContentResponseUsageMetadata(
            prompt_token_count=1000, cached_content_token_count=600, candidates_token_count=10, thoughts_token_count=None
        )
    )
    counted = _counted(google.usage_from_chunk(gemini))
    assert (counted.input_tokens, counted.cache_read_tokens) == (400, 600)


def test_input_written_to_the_cache_is_not_counted_twice():
    """gpt-5.6 counts what it writes to its cache in the total too, and bills
    it at a price of its own: left in, it is paid for twice in every sum."""
    response = SimpleNamespace(
        type="response.completed",
        response=SimpleNamespace(
            usage=SimpleNamespace(
                input_tokens=1000,
                output_tokens=50,
                input_tokens_details=SimpleNamespace(cached_tokens=600, cache_write_tokens=300),
                output_tokens_details=SimpleNamespace(reasoning_tokens=20),
            )
        ),
    )
    assert _counted(openai.usage_from_event(response)) == Usage(100, 50, 600, 300, thinking_tokens=20)
    chunk = SimpleNamespace(
        usage=SimpleNamespace(
            prompt_tokens=1000,
            completion_tokens=50,
            prompt_tokens_details=SimpleNamespace(cached_tokens=600, cache_write_tokens=300),
            completion_tokens_details=SimpleNamespace(reasoning_tokens=20),
        )
    )
    assert _counted(openai.usage_from_chunk(cast(Any, chunk))) == Usage(100, 50, 600, 300, thinking_tokens=20)


def test_thinking_is_told_apart_from_the_answer_where_the_vendor_says():
    gemini = genai_types.GenerateContentResponse(
        usage_metadata=genai_types.GenerateContentResponseUsageMetadata(prompt_token_count=9, candidates_token_count=10, thoughts_token_count=30)
    )
    counted = _counted(google.usage_from_chunk(gemini))
    assert (counted.output_tokens, counted.thinking_tokens) == (40, 30)


def test_a_claude_answer_says_what_it_cached_for_an_hour_and_how_much_it_thought():
    """The start says what was written and for how long, the end how much of
    the output was thinking; merged, they are the whole count."""
    counts = {"input_tokens": 5, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 900}
    lives = {"ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 700}
    started = event(
        type="message_start",
        message={
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-5",
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {**counts, "cache_creation": lives},
        },
    )
    ended = event(
        type="message_delta",
        delta={"stop_reason": "end_turn", "stop_sequence": None},
        usage={"output_tokens": 80, "output_tokens_details": {"thinking_tokens": 60}},
    )
    whole = _counted(anthropic.usage_from_chunk(started)).merge(_counted(anthropic.usage_from_chunk(ended)))
    assert whole == Usage(5, 80, 0, 900, thinking_tokens=60, cache_write_1h_tokens=700)
