from ..common import Usage
from .base import Provider, GetPydanticStream

from dotenv import load_dotenv
import instructor
from openai import AsyncOpenAI
from openai.types.chat.chat_completion_chunk import ChatCompletionChunk
from pydantic import BaseModel

from dataclasses import dataclass
import functools
import os
from typing import Any, Literal

load_dotenv()
api_key = os.getenv("OPENAI_API_KEY")



@functools.cache
def client() -> AsyncOpenAI:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`configured` below)."""
    return AsyncOpenAI(api_key=api_key)


@functools.cache
def instructor_client():
    return instructor.from_openai(client())


def delta_content_from_chunk(chunk: ChatCompletionChunk) -> str | None:
    if not getattr(chunk, "choices", None):
        return None

    if len(chunk.choices) == 0:
        return None

    content = chunk.choices[0].delta.content

    if content is None:
        return None

    return content


def usage_from_chunk(chunk: ChatCompletionChunk) -> Usage | None:
    """The counts on the final chunk, sent when `stream_options` asks for them."""
    counted = getattr(chunk, "usage", None)
    if counted is None:
        return None
    details = getattr(counted, "prompt_tokens_details", None)
    return Usage(
        input_tokens=getattr(counted, "prompt_tokens", None),
        output_tokens=getattr(counted, "completion_tokens", None),
        cache_read_tokens=getattr(details, "cached_tokens", None),
        cache_write_tokens=getattr(details, "cache_write_tokens", None),
    )


def _arguments_from_metadata(
    metadata: "OpenAIProvider.ModelMetadata | None",
) -> dict[str, Any]:
    """What this request asked for, of the things this API takes by argument.

    Left out entirely when nobody said, rather than defaulted here: a model
    with no reasoning to configure rejects the argument outright, and the
    caller that knows which model it named is the one that knows whether it
    takes one.
    """
    if metadata is None:
        return {}

    args: dict[str, Any] = {}
    if metadata.reasoning_effort is not None:
        args["reasoning_effort"] = metadata.reasoning_effort
    if metadata.max_completion_tokens is not None:
        args["max_completion_tokens"] = metadata.max_completion_tokens
    return args


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    return await client().chat.completions.create(
        model=request.model,
        messages=request.messages,
        stream=True,
        stream_options={"include_usage": True},
        **_arguments_from_metadata(
            Provider.model_metadata(request, OpenAIProvider.ModelMetadata)
        ),
    )


async def produce_pydantic_models[ModelT: BaseModel](
    request: "Provider.PydanticStream.Request[ModelT]",
):
    return instructor_client().create_partial(
        response_model=request.type,
        model=request.model,
        messages=request.messages,
        **_arguments_from_metadata(
            Provider.model_metadata(request, OpenAIProvider.ModelMetadata)
        ),
    )


class OpenAIProvider(Provider):
    PREFIXES = ("gpt",)
    KEY = "OPENAI_API_KEY"

    @property
    def configured(self) -> bool:
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        max_completion_tokens: int | None = None
        """The most it may produce, thinking included where that counts.

        HERE SO THAT EVERY MODEL CAN BE GIVEN THE SAME ONE. Anthropic REQUIRES
        a cap and the rest do not, so a caller that simply obeyed each API
        would be capping one vendor and not the others -- a difference between
        models that has nothing to do with the models, which is exactly what a
        study comparing them cannot have. See `MOST_TOKENS` in `llms/tutor/llm.py`.
        """

        reasoning_effort: (
            Literal["none", "minimal", "low", "medium", "high", "xhigh"] | None
        ) = None
        """How hard the model should think before it answers, when it can.

        WHICH VALUES A MODEL TAKES IS THE MODEL'S BUSINESS, not this union's:
        `minimal` is the floor on the gpt-5 line and is refused by later ones,
        which take `none` instead. Everything either accepts is spelled here so
        a caller can say what it means, and the API is what rejects a pairing
        that does not exist.
        """

    async def try_prepare_text_stream(self, request):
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
