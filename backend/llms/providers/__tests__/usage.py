"""`Usage.input_tokens` means the same on every provider: input read at full
price, without what the vendor's cache served (`base.uncached`)."""

from types import SimpleNamespace

from llms.providers import google, openai


def test_cached_input_is_not_counted_twice():
    response = SimpleNamespace(
        type="response.completed",
        response=SimpleNamespace(usage=SimpleNamespace(input_tokens=1000, output_tokens=50, input_tokens_details=SimpleNamespace(cached_tokens=800))),
    )
    assert openai.usage_from_event(response).input_tokens == 200
    chunk = SimpleNamespace(usage=SimpleNamespace(prompt_tokens=1000, completion_tokens=5, prompt_tokens_details=SimpleNamespace(cached_tokens=900)))
    assert openai.usage_from_chunk(chunk).input_tokens == 100  # OpenRouter reads usage this way too
    gemini = SimpleNamespace(
        usage_metadata=SimpleNamespace(prompt_token_count=1000, cached_content_token_count=600, candidates_token_count=10, thoughts_token_count=None)
    )
    assert (google.usage_from_chunk(gemini).input_tokens, google.usage_from_chunk(gemini).cache_read_tokens) == (400, 600)
