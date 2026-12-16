from .base import GetPydanticStream, GetTextStream, Provider
from .openai import delta_content_from_chunk, usage_from_chunk

from dotenv import load_dotenv
import instructor
from openai import AsyncOpenAI

from dataclasses import dataclass
import functools
import os
from pydantic import BaseModel
from typing import Any, Literal

load_dotenv()
api_key = os.getenv("OPENROUTER_API_KEY")



@functools.cache
def client() -> AsyncOpenAI:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`configured` below)."""
    return AsyncOpenAI(
        base_url="https://openrouter.ai/api/v1",
        api_key=api_key,
    )


@functools.cache
def instructor_client():
    return instructor.from_openai(client())


def _openrouter_reasoning_from_metadata(
    metadata: "OpenRouterProvider.ModelMetadata | None",
) -> dict[str, Any] | None:
    if metadata is None:
        return None

    if metadata.reasoning_enabled is False:
        return {"enabled": False}

    reasoning: dict[str, Any] = {}
    if metadata.reasoning_effort is not None:
        reasoning["effort"] = metadata.reasoning_effort
    if metadata.reasoning_max_tokens is not None:
        reasoning["max_tokens"] = metadata.reasoning_max_tokens

    if not reasoning:
        return None

    return reasoning


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    openrouter_metadata = Provider.model_metadata(
        request, OpenRouterProvider.ModelMetadata
    )

    create_args: dict[str, Any] = {
        "model": request.model,
        "messages": request.messages,
        "stream": True,
        "stream_options": {"include_usage": True},
    }

    reasoning = _openrouter_reasoning_from_metadata(openrouter_metadata)
    if reasoning is not None:
        create_args["extra_body"] = {"reasoning": reasoning}

    if openrouter_metadata is not None and openrouter_metadata.max_tokens is not None:
        create_args["max_tokens"] = openrouter_metadata.max_tokens

    return await client().chat.completions.create(**create_args)


async def produce_pydantic_models[ModelT: BaseModel](
    request: "Provider.PydanticStream.Request[ModelT]",
):
    metadata = Provider.model_metadata(request, OpenRouterProvider.ModelMetadata)

    create_args: dict[str, Any] = {
        "response_model": request.type,
        "model": request.model,
        "messages": request.messages,
    }

    reasoning = _openrouter_reasoning_from_metadata(metadata)
    if reasoning is not None:
        create_args["extra_body"] = {"reasoning": reasoning}

    if metadata is not None and metadata.max_tokens is not None:
        create_args["max_tokens"] = metadata.max_tokens

    return instructor_client().create_partial(**create_args)


class OpenRouterProvider(Provider):
    PREFIXES = ("qwen", "moonshot", "openrouter/")
    KEY = "OPENROUTER_API_KEY"

    @property
    def configured(self) -> bool:
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        max_tokens: int | None = None
        """The most it may produce, thinking included where that counts.

        HERE SO THAT EVERY MODEL CAN BE GIVEN THE SAME ONE. Anthropic REQUIRES
        a cap and the rest do not, so a caller that simply obeyed each API
        would be capping one vendor and not the others -- a difference between
        models that has nothing to do with the models, which is exactly what a
        study comparing them cannot have. See `MOST_TOKENS` in `llms/tutor/llm.py`.
        """

        reasoning_enabled: bool | None = None
        reasoning_effort: (
            Literal["xhigh", "high", "medium", "low", "minimal", "none"] | None
        ) = None
        reasoning_max_tokens: int | None = None

    async def try_prepare_text_stream(self, request) -> GetTextStream | None:
        if not self.serves(request.model):
            return None

        async def stream():
            return Provider.TextStream.FromChunks(
                request,
                raw_chunk_producer=produce_raw_chunks,
                delta_content_from_chunk=delta_content_from_chunk,
                usage_from_chunk=usage_from_chunk,
            )

        return stream

    async def try_prepare_pydantic_stream[ModelT: BaseModel](
        self,
        request: "Provider.PydanticStream.Request[ModelT]",
    ) -> GetPydanticStream[ModelT] | None:
        if not self.serves(request.model):
            return None

        async def stream():
            return Provider.PydanticStream.FromModels(
                request,
                model_producer=produce_pydantic_models,
            )

        return stream
