"""`Usage.input_tokens` means the same on every provider: input read at full
price, without what the vendor's cache served (`base.uncached`)."""

from types import SimpleNamespace

from google.genai import types as genai_types
from openai.types.chat import ChatCompletionChunk
from openai.types.completion_usage import CompletionUsage, PromptTokensDetails

from llms.common import Usage
from llms.providers import google, openai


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
