"""Other vendors' models through OpenRouter, which speaks OpenAI's Chat
Completions: `OpenRouterProvider`.

Serves model ids beginning `qwen`, `moonshot` or `openrouter/`, when
`OPENROUTER_API_KEY` is set. `__tests__/openrouter_tools.py` shows tool use
against the shapes it streams.
"""

from ..common import Msg
from .base import (
    Event,
    GetPydanticStream,
    GetTextStream,
    Provider,
    Tool,
    ToolCall,
    call_arguments,
    openai_tool_call,
    uses_tools,
)
from .msg_content import Part, extract_text, normalize_parts
from .openai import delta_content_from_chunk, usage_from_chunk

from dotenv import load_dotenv
import instructor
from openai import AsyncOpenAI
from openai.types.chat import ChatCompletionChunk

from dataclasses import dataclass
import functools
import json
import os
from pydantic import BaseModel
from typing import Any, Literal, Sequence
import uuid

load_dotenv()
api_key = os.getenv("OPENROUTER_API_KEY")



@functools.cache
def client() -> AsyncOpenAI:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`is_configured` below)."""
    return AsyncOpenAI(
        base_url="https://openrouter.ai/api/v1",
        api_key=api_key,
    )


@functools.cache
def instructor_client():
    """`client()` wrapped by instructor, for structured answers. Built on first use."""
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


# -- tools: OpenAI's Chat Completions, as OpenRouter speaks it ---------------------------


def tool_definitions(tools: Sequence[Tool]) -> list[dict[str, Any]]:
    """Ours, as Chat Completions takes them: the schema is `parameters`."""
    return [
        {
            "type": "function",
            "function": {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.input_schema,
            },
        }
        for tool in tools
    ]


class ToolCallCollector:
    """Rebuilds the calls and the turn from a Chat Completions stream.

    A CALL COMES IN PIECES, keyed by its `index` in the turn: the first delta
    for an index carries the call's `id` and `name`, and every delta carries
    a fragment of its arguments' JSON, to be joined in order. So nothing is
    yielded per chunk; `finish` is called at the end of the stream and yields
    every call, whole, and then the turn.

    AT THE END OF THE STREAM, NOT AT `finish_reason`, which OpenRouter may
    send twice. `keep_reasoning` collects the `reasoning_details` it wants
    back (see `REASONING_BACK`).
    """

    def __init__(self, *, keep_reasoning: bool = False) -> None:
        self.text = ""
        self.calls: dict[int, dict[str, str]] = {}
        self.keep_reasoning = keep_reasoning
        self.reasoning: list[dict[str, Any]] = []

    def __call__(self, chunk: ChatCompletionChunk) -> list[Any]:
        for choice in getattr(chunk, "choices", None) or []:
            if choice.index != 0:
                continue
            delta = choice.delta
            if delta.content:
                self.text += delta.content
            for piece in delta.tool_calls or []:
                call = self.calls.setdefault(piece.index, {"id": "", "name": "", "arguments": ""})
                if piece.id and not call["id"]:
                    call["id"] = piece.id
                function = piece.function
                if function is not None:
                    if function.name and not call["name"]:
                        call["name"] = function.name
                    call["arguments"] += function.arguments or ""
            if self.keep_reasoning:
                for detail in getattr(delta, "reasoning_details", None) or []:
                    self._add_reasoning(dict(detail))
        return []

    def _add_reasoning(self, piece: dict[str, Any]) -> None:
        """A fragment of one reasoning detail, joined onto the detail with its
        `index` -- text, summary or encrypted data arrive a few words at a
        time, and go back as one."""
        same = next(
            (
                detail
                for detail in self.reasoning
                if "index" in piece
                and detail.get("index") == piece["index"]
                and detail.get("type") == piece.get("type")
            ),
            None,
        )
        if same is None:
            self.reasoning.append(piece)
            return
        for key, value in piece.items():
            if key in ("text", "summary", "data") and isinstance(value, str):
                same[key] = (same.get(key) or "") + value
            elif value is not None:
                same[key] = value

    def finish(self) -> list[Any]:
        """Every call, whole and in the order the model made them, then the
        turn. A call with arguments that are not a JSON object fails the
        stream (`call_arguments`)."""
        calls = [
            ToolCall(
                # Not every host behind OpenRouter names its calls.
                id=call["id"] or f"call_{uuid.uuid4().hex}",
                name=call["name"],
                input=call_arguments(call["arguments"]),
            )
            for _, call in sorted(self.calls.items())
        ]
        turn: dict[str, Any] = {"role": "assistant", "content": self.text}
        if calls:
            turn["tool_calls"] = [openai_tool_call(call) for call in calls]
        if self.reasoning:
            turn["reasoning_details"] = self.reasoning
        return [
            *(Event.ToolCall(type="tool_call", payload=call) for call in calls),
            Event.Turn(type="turn", payload=turn),
        ]


def chat_messages(messages: Sequence[Msg], *, keep: Sequence[str] = ()) -> Sequence[Msg]:
    """The conversation as Chat Completions takes it, tool calls and all.

    WITHOUT TOOLS, UNTOUCHED: the very list given, as it always was.

    With them, every message is rebuilt from the fields this API knows, so
    that what other providers keep on a message -- `anthropic_content`,
    `gemini_parts`, a result's `is_error` -- never reaches an API that
    refuses fields it does not know. `keep` names any extra field of an
    assistant message to pass on (OpenRouter's `reasoning_details`).

      * An assistant message keeps its text and `tool_calls`; its content is
        null rather than empty when it only called.
      * A `tool` message holds TEXT ONLY here. A result that failed says so
        in its text, there being no flag for it; a result's pictures go in
        one user message after the last result of the turn -- nothing may
        come between a call and its answers -- each introduced by its call.
    """
    if not uses_tools(messages):
        return messages

    out: list[dict[str, Any]] = []
    pictures: list[dict[str, Any]] = []

    def show_pictures() -> None:
        if pictures:
            out.append({"role": "user", "content": list(pictures)})
            pictures.clear()

    for message in messages:
        role = message.get("role")
        if role == "tool":
            content = message.get("content")
            text = extract_text(content) or "(nothing)"
            if message.get("is_error"):
                text = f"ERROR: {text}"
            call = message.get("tool_call_id")
            out.append({"role": "tool", "tool_call_id": call, "content": text})
            images = [_image_part(part) for part in normalize_parts(content)]
            images = [image for image in images if image is not None]
            if images:
                pictures_phrase = "picture" if len(images) == 1 else f"{len(images)} pictures"
                pictures.append({"type": "text", "text": f"The {pictures_phrase} the call {call} returned:"})
                pictures.extend(images)
            continue
        show_pictures()
        if role == "assistant":
            calls = message.get("tool_calls")
            assistant_message: dict[str, Any] = {
                "role": "assistant",
                "content": message.get("content") or (None if calls else ""),
            }
            if calls:
                assistant_message["tool_calls"] = [
                    {
                        "id": call["id"],
                        "type": "function",
                        "function": {
                            "name": call["function"]["name"],
                            "arguments": _as_json(call["function"].get("arguments")),
                        },
                    }
                    for call in calls
                ]
            for field in keep:
                if message.get(field):
                    assistant_message[field] = message[field]
            out.append(assistant_message)
            continue
        out.append({key: message[key] for key in ("role", "content", "name") if key in message})
    show_pictures()
    return out


def _as_json(arguments: Any) -> str:
    if isinstance(arguments, str):
        return arguments or "{}"
    return json.dumps(arguments or {})


def _image_part(part: Any) -> dict[str, Any] | None:
    if isinstance(part, Part.DataImage):
        url = f"data:{part.media_type};base64,{part.data_base64}"
    elif isinstance(part, Part.UrlImage):
        url = part.url
    else:
        return None
    return {"type": "image_url", "image_url": {"url": url}}


REASONING_BACK = ("reasoning_details",)
"""What OpenRouter wants back on an assistant message that called tools,
beyond OpenAI's fields: the model's reasoning, as it streamed it.

THINKING MODELS NEED IT TO GO ON. OpenRouter passes it to whichever host
serves the model, in that host's own form -- Kimi's reasoning content, a
Gemini thought signature, Claude's signed thinking -- and several of them
refuse, or lose the thread, when a turn with calls comes back without it. It
streams as fragments keyed by `index`, joined back into whole details by
`ToolCallCollector`.
"""


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    """Start a streamed `chat.completions.create` at OpenRouter."""
    openrouter_metadata = Provider.model_metadata(
        request, OpenRouterProvider.ModelMetadata
    )

    create_args: dict[str, Any] = {
        "model": request.model,
        "messages": chat_messages(request.messages, keep=REASONING_BACK),
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if request.tools:
        create_args["tools"] = tool_definitions(request.tools)
        if request.tool_choice == "none":
            create_args["tool_choice"] = "none"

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
    """Models served through OpenRouter (`qwen...`, `moonshot...`,
    `openrouter/...`), over OpenAI's Chat Completions."""

    PREFIXES = ("qwen", "moonshot", "openrouter/")
    KEY = "OPENROUTER_API_KEY"

    @property
    def is_configured(self) -> bool:
        """Whether `OPENROUTER_API_KEY` is set."""
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        """Settings for a request through OpenRouter, in `Request.model_metadata`."""

        max_tokens: int | None = None
        """The most it may produce, thinking included where that counts.

        HERE SO THAT EVERY MODEL CAN BE GIVEN THE SAME ONE. Anthropic REQUIRES
        a cap and the rest do not, so a caller that simply obeyed each API
        would be capping one vendor and not the others -- a difference between
        models that has nothing to do with the models, which is exactly what a
        study comparing them cannot have. See `MOST_TOKENS` in `llms/tutor/llm.py`.
        """

        reasoning_enabled: bool | None = None
        """False turns reasoning off, whatever else is said."""
        reasoning_effort: (
            Literal["xhigh", "high", "medium", "low", "minimal", "none"] | None
        ) = None
        reasoning_max_tokens: int | None = None
        """The most tokens it may reason with."""

    async def try_prepare_text_stream(self, request) -> GetTextStream | None:
        """OpenAI's Chat Completions, through OpenRouter. With tools, calls
        come out of `ToolCallCollector` and results go back as
        `chat_messages` describes, with the model's `reasoning_details` on
        the assistant message that made the calls (see `REASONING_BACK`);
        without, exactly the plain stream it always was."""
        if not self.serves(request.model):
            return None

        async def stream():
            collector = ToolCallCollector(keep_reasoning=True) if request.tools else None
            return Provider.TextStream.FromChunks(
                request,
                raw_chunk_producer=produce_raw_chunks,
                delta_content_from_chunk=delta_content_from_chunk,
                usage_from_chunk=usage_from_chunk,
                events_from_chunk=collector,
                events_at_end=collector.finish if collector else None,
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
