"""One way to stream from any model: `Provider`, its requests, and the events
its streams yield.

A caller builds a `Provider.TextStream.Request` and hands it to
`Provider.TextStream.Select` with the providers it has. The first that
serves the model starts the stream; the caller reads `Event`s from it and
never learns which vendor answered. `Tool` says how tool use goes through it.
Each vendor's module (`anthropic.py`, `google.py`, `openai.py`,
`openrouter.py`) is one `Provider`.

`__tests__/streams.py` specifies what every stream promises.
"""

from ..common import Msg, Chunk, Usage as TokenUsage
from ..utils import build_from_json_schema

from dataclasses import dataclass, field, replace
import json
from pydantic import BaseModel

from abc import ABC, abstractmethod
from typing import (
    Awaitable,
    Callable,
    AsyncIterator,
    Literal,
    List,
    NamedTuple,
    Optional,
    Sequence,
    TYPE_CHECKING,
    Any,
)

if TYPE_CHECKING:
    from .anthropic import AnthropicProvider
    from .google import GoogleProvider
    from .openai import OpenAIProvider
    from .openrouter import OpenRouterProvider

    type ModelMetadata = (
        OpenAIProvider.ModelMetadata
        | AnthropicProvider.ModelMetadata
        | GoogleProvider.ModelMetadata
        | OpenRouterProvider.ModelMetadata
    )
else:
    type ModelMetadata = object


@dataclass(frozen=True)
class Tool:
    """A tool the model may call: a name, what it is for, and the JSON schema
    of its input.

    EVERY PROVIDER TAKES IT, and a caller never needs to know which one is
    answering. One round of tool use, the same everywhere:

      1. Offer tools in `Provider.TextStream.Request.tools`.
      2. The stream yields text chunks as it always does, an `Event.ToolCall`
         for each call the model makes, and -- once the model has finished --
         one `Event.Turn`: the assistant's message, ready to send back.
      3. To answer, append that message AS IT IS, then one message per call,
         in order: `{"role": "tool", "tool_call_id": call.id, "content": ...}`
         -- content a string, or OpenAI-style parts (`text`, and `image_url`
         for pictures) -- plus `"is_error": True` for a call that failed.
         Then ask again, with the same tools; offer none to make it answer.

    The messages stay in OpenAI's shape, as everywhere in this package: the
    turn carries `tool_calls` in OpenAI's form, which any provider can read,
    and beside them the provider's own record of the turn, which only it
    reads. Each provider turns all of it into what its API wants:

      * Anthropic -- `tools` with `input_schema`; the turn's content blocks go
        back verbatim (`anthropic_content`: thinking and its signature
        included, which the API requires), and every result after a turn goes
        in one user message of `tool_result` blocks. See `anthropic.py`.
      * OpenAI -- THE RESPONSES API whenever tools are in the conversation,
        because Chat Completions refuses them from a model asked to reason.
        Nothing is stored at OpenAI: the turn's output items, encrypted
        reasoning included, go back verbatim (`openai_output`), and each
        result is a `function_call_output`, pictures inside. See `openai.py`.
      * Gemini -- function declarations (`parameters_json_schema`); the
        model's parts go back verbatim (`gemini_parts`: Gemini 3 refuses a
        call sent back without its thought signature), and one user turn of
        `function_response` parts answers them, pictures inside. See
        `google.py`.
      * OpenRouter -- Chat Completions: the assistant message with
        `tool_calls` and the model's `reasoning_details`, then a `tool`
        message per result. Results hold text only, so pictures follow in a
        user message. See `openrouter.py`.

    The tests in `providers/__tests__` (`*_tools.py`) show each of these
    against the shapes the real APIs stream.
    """

    name: str
    description: str
    input_schema: dict[str, Any]


@dataclass(frozen=True)
class ToolCall:
    """One call the model made: run `name` on `input`, and answer with `id`."""

    id: str
    name: str
    input: dict[str, Any]


class Event:
    """What a stream yields. Each has a `type` to switch on and a `payload`.

    A text stream yields, in order: `Text` chunks, with `ToolCall`s among
    them when tools were offered; then a `Turn`, when tools were offered and
    the stream finished; then `Error`, if it failed; then `Usage`, if the
    vendor counted. An interrupted or failed stream has no `Turn`.
    """

    class ToolCall(NamedTuple):
        """A call the model made, whole: its arguments are all there."""

        payload: "ToolCall"
        type: Literal["tool_call"]

    class Turn(NamedTuple):
        """The whole of what the model said this turn, once it has finished
        saying it: the assistant's message, to append to the conversation as
        it is before the results of its calls (see `Tool`).

        `{"role": "assistant", "content": <its text>, "tool_calls": [...]}`
        -- `tool_calls` in OpenAI's shape, and only when it made some -- plus
        whatever the provider needs back of its own: `anthropic_content`,
        `gemini_parts`, `openai_output`, OpenRouter's `reasoning_details`.
        Those are why the caller should not build this message itself:
        Anthropic with thinking, and Gemini 3 always, refuse to go on from a
        turn that lost any of it, and the others lose their reasoning.

        Only when tools are offered; a plain text stream has no turn."""

        payload: dict[str, Any]
        type: Literal["turn"]

    class Text(NamedTuple):
        """Some more of the answer. A vendor's empty frames may arrive as empty deltas."""

        payload: Chunk.Text
        type: Literal["chunk"]

    class Pydantic[ModelT: BaseModel](NamedTuple):
        """The structured answer so far, as a partly filled model."""

        payload: Chunk.Pydantic[ModelT]
        type: Literal["chunk"]

    class Usage(NamedTuple):
        """What the request cost, merged from every count the vendor sent.
        Last in the stream, even after an `Error`."""

        payload: TokenUsage
        type: Literal["usage"]

    class Error(NamedTuple):
        """The stream failed, with what it raised. Nothing but `Usage` follows."""

        payload: Exception
        type: Literal["error"]


type TextStream = AsyncIterator[
    Event.Text | Event.Usage | Event.Error | Event.ToolCall | Event.Turn
]
type GetTextStream = Callable[[], Awaitable[TextStream]]

type PydanticStream[ModelT: BaseModel] = AsyncIterator[
    Event.Pydantic[ModelT] | Event.Error
]
type GetPydanticStream[ModelT: BaseModel] = Callable[
    [], Awaitable[PydanticStream[ModelT]]
]
type SchemaStream = PydanticStream[BaseModel]

type Interrupt = Callable[[], bool]

type TextProducer[T] = Callable[
    ["Provider.TextStream.Request"], Awaitable[AsyncIterator[T]]
]
type ModelProducer[ModelT: BaseModel] = Callable[
    ["Provider.PydanticStream.Request[ModelT]"], Awaitable[AsyncIterator[ModelT]]
]
type DeltaContentFromChunk[T] = Callable[[T], str | None]
type EventsFromChunk[T] = Callable[[T], list["Event.ToolCall | Event.Turn"]]
type EventsAtEnd = Callable[[], list["Event.ToolCall | Event.Turn"]]
type UsageFromChunk[T] = Callable[[T], TokenUsage | None]


def uses_tools(messages: Sequence[Any]) -> bool:
    """Whether a conversation has tool calls or their results in it -- which
    a provider must send in its API's own shape even when no tools are
    offered, as on the tutor's last round."""
    return any(
        message.get("role") == "tool" or message.get("tool_calls")
        for message in messages
    )


def uncached(total: int | None, cached: int | None) -> int | None:
    """Input read at full price: a vendor's total less what its cache served.

    ONE MEANING FOR `Usage.input_tokens` ACROSS VENDORS. Anthropic reports
    input that was not served from its cache; OpenAI, Gemini and OpenRouter
    report every input token, cached or not, with the cached ones counted
    again apart. Summed, compared or budgeted without this, a cached Gemini
    answer reads as several times the cost of the same Claude one."""
    if total is None or not cached:
        return total
    return max(0, total - cached)


def call_arguments(raw: str) -> dict[str, Any]:
    """A call's arguments, from the JSON the model streamed. Empty is no
    arguments; anything that is not a JSON object fails the stream, as a
    broken call does on any provider."""
    if not raw.strip():
        return {}
    arguments = json.loads(raw)
    if not isinstance(arguments, dict):
        raise ValueError(f"tool call arguments are not an object: {raw[:200]}")
    return arguments


def openai_tool_call(call: ToolCall) -> dict[str, Any]:
    """One call as an entry of an assistant message's `tool_calls`, in
    OpenAI's shape -- arguments as a JSON string -- which is how every
    provider's `Event.Turn` records its calls, so that any of them can read
    a conversation another wrote."""
    return {
        "id": call.id,
        "type": "function",
        "function": {"name": call.name, "arguments": json.dumps(call.input)},
    }


class Base:
    @dataclass(frozen=True, kw_only=True)
    class Request:
        """What every request has, whatever it streams."""

        messages: List[Msg]
        """The conversation, in OpenAI's Chat Completions shape."""
        model: str
        """The model's id. Its prefix picks the provider (`Provider.PREFIXES`)."""
        model_metadata: List[ModelMetadata] = field(default_factory=list)
        """Settings for particular providers: each reads its own
        `ModelMetadata` from this list and ignores the others."""
        interrupt: Optional[Interrupt] = None
        """Asked before each chunk. True stops the stream there."""
        fallback_model: Optional[str] = None
        """Asked for once, when no provider serves `model`."""


class Provider(ABC):
    """One vendor's models, behind the same streams as every other's.

    A subclass says which models it serves (`PREFIXES`, `configured`) and
    prepares streams for them (`try_prepare_text_stream`,
    `try_prepare_pydantic_stream`). Callers use the classmethods on
    `TextStream`, `PydanticStream` and `SchemaStream`, never a provider's own
    methods.
    """

    PREFIXES: tuple[str, ...] = ()
    """The model ids this provider serves, by prefix."""
    KEY: str = ""
    """The environment variable holding its API key, for messages and docs."""

    @property
    def is_configured(self) -> bool:
        """Whether its key is set. A provider without one takes no request, so
        its models are not offered and a question naming one falls back."""
        return True

    def serves(self, model: str) -> bool:
        """Whether this provider would answer `model`: one of its own, and it
        has the key to ask."""
        return model.startswith(self.PREFIXES) and self.is_configured

    @staticmethod
    async def _Collect[ItemT](stream: AsyncIterator[ItemT]) -> list[ItemT]:
        items: list[ItemT] = []
        async for item in stream:
            items.append(item)
        return items

    @staticmethod
    async def _Select[RequestT: Base.Request, StreamT](
        request: RequestT,
        providers: Sequence["Provider"],
        try_prepare: Callable[
            ["Provider", RequestT],
            Awaitable[Callable[[], Awaitable[StreamT]] | None],
        ],
    ) -> StreamT:
        for provider in providers:
            starter = await try_prepare(provider, request)
            if starter is not None:
                return await starter()  # only one stream actually starts

        if request.fallback_model is not None:
            fallback_request = replace(
                request,
                model=request.fallback_model,
                fallback_model=None,
            )
            return await Provider._Select(
                fallback_request,
                providers,
                try_prepare,
            )

        raise ValueError(f"No provider accepted model={request.model}")

    @classmethod
    def model_metadata[MetadataT](
        cls,
        request: Base.Request,
        metadata_type: type[MetadataT],
    ) -> MetadataT | None:
        """The first entry of `request.model_metadata` of this type, or None."""
        return next(
            (
                metadata
                for metadata in request.model_metadata
                if isinstance(metadata, metadata_type)
            ),
            None,
        )

    class TextStream:
        """A stream of text, and of tool calls when tools are offered."""

        @dataclass(frozen=True, kw_only=True)
        class Request(Base.Request):
            tools: Sequence[Tool] = ()
            """Offered to the model. Empty -- the default -- is a plain text
            stream exactly as before tools existed."""
            tool_choice: Literal["auto", "none"] = "auto"
            """`none`: the tools are declared but the model may not call
            any, so it answers in words. HOW TO END A TOOL LOOP: the
            conversation keeps the tools it was asked with -- Anthropic
            refuses `tool_use` blocks in a request that declares no tools,
            and every provider's prompt cache begins with the tools, so
            dropping them on the last round misses the whole cache."""

        @classmethod
        async def FromChunks[ChunkT](
            cls,
            request: Request,
            *,
            raw_chunk_producer: TextProducer[ChunkT],
            delta_content_from_chunk: DeltaContentFromChunk[ChunkT],
            usage_from_chunk: UsageFromChunk[ChunkT] | None = None,
            events_from_chunk: EventsFromChunk[ChunkT] | None = None,
            events_at_end: EventsAtEnd | None = None,
        ) -> TextStream:
            """Events from a provider's raw stream.

            `events_from_chunk` sees every chunk before its text is yielded;
            `events_at_end` is asked once the stream has run out -- not after
            an error or an interrupt -- for what can only be known then: a
            call whose arguments came in pieces, or the turn as a whole.

            Never raises: a failure is yielded as `Event.Error`. See
            `__tests__/streams.py`.
            """
            i = 0
            accumulated_text = ""
            usage: TokenUsage | None = None
            interrupted = False

            try:
                async for chunk in await raw_chunk_producer(request):
                    if request.interrupt and request.interrupt():
                        interrupted = True
                        break

                    if usage_from_chunk is not None:
                        chunk_usage = usage_from_chunk(chunk)
                        if chunk_usage is not None:
                            usage = chunk_usage if usage is None else usage.merge(chunk_usage)

                    if events_from_chunk is not None:
                        for event in events_from_chunk(chunk):
                            yield event

                    content = delta_content_from_chunk(chunk)
                    if content is None:
                        continue

                    accumulated_text += content
                    yield Event.Text(
                        type="chunk",
                        payload=Chunk.Text(delta=content, accumulated_text=accumulated_text, i=i),
                    )
                    i += 1
                if events_at_end is not None and not interrupted:
                    for event in events_at_end():
                        yield event
            except Exception as e:
                yield Event.Error(type="error", payload=e)

            if usage is not None:
                yield Event.Usage(type="usage", payload=usage)

        @classmethod
        async def Select(
            cls,
            request: "Provider.TextStream.Request",
            *providers: "Provider",
        ) -> TextStream:
            """Start the stream with the first of `providers` that serves the
            model; no other starts.

            If none does, the same with `request.fallback_model`, once.
            Raises `ValueError` if nobody serves that either. Errors after the
            start arrive in the stream, as `Event.Error`.
            """
            return await Provider._Select(
                request,
                providers,
                lambda provider, req: provider.try_prepare_text_stream(req),
            )

        @classmethod
        async def Collect(
            cls,
            stream: TextStream,
        ) -> list[
            Event.Text | Event.Usage | Event.Error | Event.ToolCall | Event.Turn
        ]:
            """Every event of the stream, in order, once it has ended."""
            return await Provider._Collect(stream)

    class PydanticStream:
        """A stream of one structured answer, as it fills in a pydantic model."""

        @dataclass(frozen=True, kw_only=True)
        class Request[ModelT: BaseModel](Base.Request):
            type: type[ModelT]
            """The model the answer must fit."""

        @classmethod
        async def FromModels[ModelT: BaseModel](
            cls,
            request: "Provider.PydanticStream.Request[ModelT]",
            *,
            model_producer: ModelProducer[ModelT],
        ) -> PydanticStream[ModelT]:
            """Events from a provider's stream of partial models. Never
            raises: a failure is yielded as `Event.Error`."""
            i = 0
            previous_model: ModelT | None = None
            try:
                async for model in await model_producer(request):
                    if request.interrupt and request.interrupt():
                        break

                    yield Event.Pydantic[ModelT](
                        type="chunk",
                        payload=Chunk.Pydantic[ModelT](
                            current=model, previous=previous_model, i=i
                        ),
                    )
                    previous_model = model
                    i += 1
            except Exception as e:
                yield Event.Error(type="error", payload=e)

        @classmethod
        async def Select[ModelT: BaseModel](
            cls,
            request: "Provider.PydanticStream.Request[ModelT]",
            *providers: "Provider",
        ) -> PydanticStream[ModelT]:
            """As `TextStream.Select`, for a structured answer."""
            return await Provider._Select(
                request,
                providers,
                lambda provider, req: provider.try_prepare_pydantic_stream(req),
            )

        @classmethod
        async def Collect[ModelT: BaseModel](
            cls,
            stream: PydanticStream[ModelT],
        ) -> list[Event.Pydantic[ModelT] | Event.Error]:
            """Every event of the stream, in order, once it has ended."""
            return await Provider._Collect(stream)

    class SchemaStream:
        """A `PydanticStream` for a model given as a JSON schema."""

        @dataclass(frozen=True, kw_only=True)
        class Request(Base.Request):
            schema: str
            """A JSON schema, as text. Its `title`, if any, names the model to answer with."""

        @classmethod
        async def Select(
            cls,
            request: "Provider.SchemaStream.Request",
            *providers: "Provider",
        ) -> SchemaStream:
            """As `PydanticStream.Select`, with the model built from
            `request.schema` (see `build_from_json_schema`)."""
            model_type = build_from_json_schema(request.schema)
            pydantic_request = Provider.PydanticStream.Request[BaseModel](
                messages=request.messages,
                model=request.model,
                model_metadata=request.model_metadata,
                interrupt=request.interrupt,
                fallback_model=request.fallback_model,
                type=model_type,
            )
            return await Provider.PydanticStream.Select(pydantic_request, *providers)

        @classmethod
        async def Collect(
            cls,
            stream: SchemaStream,
        ) -> list[Event.Pydantic[BaseModel] | Event.Error]:
            """Every event of the stream, in order, once it has ended."""
            return await Provider._Collect(stream)

    @abstractmethod
    async def try_prepare_text_stream(
        self,
        request: "Provider.TextStream.Request",
    ) -> Optional[GetTextStream]:
        """None if this provider does not serve `request.model`; otherwise a
        function that starts the stream. Nothing is sent until it is called."""
        raise NotImplementedError

    @abstractmethod
    async def try_prepare_pydantic_stream[ModelT: BaseModel](
        self,
        request: "Provider.PydanticStream.Request[ModelT]",
    ) -> Optional[GetPydanticStream[ModelT]]:
        """As `try_prepare_text_stream`, for a structured answer."""
        raise NotImplementedError
