"""Gemini, through the google-genai SDK: `GoogleProvider`.

Serves model ids beginning `gemini` or `learnlm`, when `GEMINI_API_KEY` is
set. Tool use is as `base.Tool` describes; `__tests__/gemini_tools.py` shows
it against the shapes the API streams.
"""

from ..common import Msg, Usage
from .base import uncached, Event, GetPydanticStream, GetTextStream, Provider, Tool, ToolCall, openai_tool_call
from .msg_content import Part, PartUnion, extract_text, normalize_parts

from dotenv import load_dotenv
from google import genai
from google.genai import types as genai_types
import instructor
from pydantic import BaseModel

from dataclasses import dataclass
import functools
import json
import mimetypes
import os
from typing import Any, Literal, Sequence, cast
import uuid

load_dotenv()
api_key = os.getenv("GEMINI_API_KEY")



@functools.cache
def client() -> genai.Client:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`is_configured` below)."""
    return genai.Client(api_key=api_key)


@functools.cache
def instructor_client():
    """`client()` wrapped by instructor, for structured answers. Built on first use."""
    return instructor.from_genai(client(), use_async=True)


type ThinkingLevelValue = Literal[
    "low",
    "medium",
    "high",
    "minimal",
    "unspecified",
]


def _to_thinking_level_enum(
    thinking_level: ThinkingLevelValue | None,
) -> genai_types.ThinkingLevel | None:
    if thinking_level is None or thinking_level == "":
        return None

    level_map: dict[ThinkingLevelValue, genai_types.ThinkingLevel] = {
        "low": genai_types.ThinkingLevel.LOW,
        "medium": genai_types.ThinkingLevel.MEDIUM,
        "high": genai_types.ThinkingLevel.HIGH,
        "minimal": genai_types.ThinkingLevel.MINIMAL,
        "unspecified": genai_types.ThinkingLevel.THINKING_LEVEL_UNSPECIFIED,
    }

    return level_map[thinking_level]


def _config_from_metadata(
    model_metadata: "GoogleProvider.ModelMetadata | None",
) -> genai_types.GenerateContentConfigDict:
    config: genai_types.GenerateContentConfigDict = {}
    if model_metadata is None:
        return config

    thinking_config: genai_types.ThinkingConfigDict = {}

    enum_thinking_level = _to_thinking_level_enum(model_metadata.thinking_level)
    if enum_thinking_level is not None:
        thinking_config["thinking_level"] = enum_thinking_level

    if thinking_config:
        config["thinking_config"] = thinking_config

    if model_metadata.max_output_tokens is not None:
        config["max_output_tokens"] = model_metadata.max_output_tokens

    return config


def _to_messages(
    request: "Provider.TextStream.Request | Provider.PydanticStream.Request",
) -> tuple[Sequence[genai_types.Content], genai_types.GenerateContentConfigDict | None]:
    system_prompt, contents = _contents(request.messages)

    if not contents:
        contents.append(
            genai_types.Content(
                role="user",
                parts=[genai_types.Part.from_text(text="")],
            )
        )

    config = _config_from_metadata(
        Provider.model_metadata(request, GoogleProvider.ModelMetadata)
    )
    if system_prompt:
        config["system_instruction"] = system_prompt

    tools: Sequence[Tool] = getattr(request, "tools", ())
    if tools:
        config["tools"] = [
            genai_types.Tool(
                function_declarations=[
                    genai_types.FunctionDeclaration(
                        name=tool.name,
                        description=tool.description,
                        parameters_json_schema=tool.input_schema,
                    )
                    for tool in tools
                ]
            )
        ]
        # Declarations only, so there is nothing for the SDK to run itself;
        # said, so that it does not try.
        config["automatic_function_calling"] = {"disable": True}
        if getattr(request, "tool_choice", "auto") == "none":
            config["tool_config"] = {"function_calling_config": {"mode": "NONE"}}

    final_config: genai_types.GenerateContentConfigDict | None = config or None

    return contents, final_config


def _contents(messages: Sequence[Msg]) -> tuple[str, list[genai_types.Content]]:
    """The system prompt, and the conversation as this API's contents.

    The messages are OpenAI's, as everywhere in this package. Without tools
    that is a user turn for each user message and a model turn for each
    assistant one. With them (see `Tool`):

      * An assistant message that carries `gemini_parts` -- the model's own
        parts, which `_TurnCollector` kept -- goes back as exactly those, so
        every `thought_signature` returns with the call it signs: Gemini 3
        refuses a call sent back without one. One without (another
        provider's turn) is rebuilt from its text and `tool_calls`.
      * Each `tool` message becomes a `function_response` part, by the name
        of the call it answers and with Gemini's own id when the call had
        one; all the results after a turn go in ONE user turn.
    """
    system: list[str] = []
    contents: list[genai_types.Content] = []
    calls_by_id: dict[str, tuple[str | None, str | None]] = {}
    """Our id of each call so far -> its function's name, and Gemini's id."""

    for message in messages:
        role = message.get("role")
        content = message.get("content")
        if role in ("system", "developer"):
            text = extract_text(content)
            if text:
                system.append(text)
            continue

        if role == "tool":
            answer = _function_response(message, calls_by_id)
            last = contents[-1] if contents else None
            if (
                last is not None
                and last.role == "user"
                and last.parts
                and all(part.function_response for part in last.parts)
            ):
                last.parts.append(answer)
            else:
                contents.append(genai_types.Content(role="user", parts=[answer]))
            continue

        if role == "assistant":
            parts = _model_parts(message, calls_by_id)
            if parts:
                contents.append(genai_types.Content(role="model", parts=parts))
            continue

        parts = _parts(normalize_parts(content))
        if parts:
            contents.append(genai_types.Content(role="user", parts=parts))

    return "\n\n".join(system), contents


def _parts(parts: Sequence[PartUnion]) -> list[genai_types.Part]:
    out: list[genai_types.Part] = []
    for part in parts:
        if isinstance(part, Part.Text):
            out.append(genai_types.Part.from_text(text=part.text))
            continue

        if isinstance(part, Part.DataImage):
            out.append(
                genai_types.Part.from_bytes(
                    data=part.data_bytes,
                    mime_type=part.media_type,
                )
            )
            continue

        if isinstance(part, Part.UrlImage):
            guessed_mime, _ = mimetypes.guess_type(part.url)
            out.append(
                genai_types.Part.from_uri(
                    file_uri=part.url,
                    mime_type=guessed_mime,
                )
            )
    return out


def _model_parts(
    message: Msg, calls_by_id: dict[str, tuple[str | None, str | None]]
) -> list[genai_types.Part]:
    """An assistant message as the model's parts, noting every call it made."""
    calls = cast(list[dict[str, Any]], message.get("tool_calls") or [])
    native = cast(list[dict[str, Any]], message.get("gemini_parts") or [])
    if native:
        parts = [genai_types.Part.model_validate(part) for part in native]
        function_calls = [part.function_call for part in parts if part.function_call]
        # The calls are in `tool_calls` in the order of their parts, which is
        # how a call made without an id of Gemini's is found again.
        for call, function_call in zip(calls, function_calls):
            calls_by_id[call["id"]] = (function_call.name, function_call.id)
        return parts

    parts = _parts(normalize_parts(message.get("content")))
    for call in calls:
        function = call.get("function", {})
        arguments = function.get("arguments") or "{}"
        name = function.get("name")
        calls_by_id[call["id"]] = (name, None)
        parts.append(
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    name=name,
                    args=json.loads(arguments) if isinstance(arguments, str) else arguments,
                )
            )
        )
    return parts


def _function_response(
    message: Msg, calls_by_id: dict[str, tuple[str | None, str | None]]
) -> genai_types.Part:
    """A result, as a `function_response` part.

    `{"output": text}`, or `{"error": text}` for a result that failed -- the
    two keys this API reads. Pictures go INSIDE the response, as parts of
    their own, each named and referred to by name from `pictures` in the
    response, which is how Gemini 3 is shown what a tool saw.
    """
    call = cast(str, message.get("tool_call_id"))
    if call not in calls_by_id:
        raise ValueError(f"a tool result for {call!r}, which no assistant message called")
    name, gemini_id = calls_by_id[call]
    content = message.get("content")

    response: dict[str, Any] = {
        "error" if message.get("is_error") else "output": extract_text(content),
    }
    pictures: list[genai_types.FunctionResponsePart] = []
    for part in normalize_parts(content):
        if isinstance(part, Part.DataImage):
            picture_name = _picture_name(call, len(pictures) + 1, part.media_type)
            pictures.append(
                genai_types.FunctionResponsePart(
                    inline_data=genai_types.FunctionResponseBlob(
                        mime_type=part.media_type, data=part.data_bytes, display_name=picture_name
                    )
                )
            )
        elif isinstance(part, Part.UrlImage):
            mime, _ = mimetypes.guess_type(part.url)
            picture_name = _picture_name(call, len(pictures) + 1, mime)
            pictures.append(
                genai_types.FunctionResponsePart(
                    file_data=genai_types.FunctionResponseFileData(
                        file_uri=part.url, mime_type=mime, display_name=picture_name
                    )
                )
            )
    if pictures:
        response["pictures"] = [
            {"$ref": (picture.inline_data or picture.file_data).display_name}  # type: ignore[union-attr]
            for picture in pictures
        ]

    return genai_types.Part(
        function_response=genai_types.FunctionResponse(
            id=gemini_id,
            name=name,
            response=response,
            parts=pictures or None,
        )
    )


def _picture_name(call: str, number: int, mime: str | None) -> str:
    extension = (mimetypes.guess_extension(mime) if mime else None) or ""
    return f"{call}-{number}{extension}"


def _parts_of(chunk: genai_types.GenerateContentResponse) -> list[genai_types.Part]:
    candidates = getattr(chunk, "candidates", None) or []
    if not candidates:
        return []
    content = getattr(candidates[0], "content", None)
    return list(getattr(content, "parts", None) or [])


class _TurnCollector:
    """Keeps the model's parts as they stream, for the turn to go back as.

    A CALL ARRIVES WHOLE, in one part, and is yielded as it comes. Its id is
    Gemini's own when there is one -- current models give one -- and made up
    otherwise, in which case the call is answered by name alone.

    THE PARTS ARE KEPT AS THEY CAME -- in `gemini_parts`, as JSON, with any
    `thought_signature` as base64 -- because Gemini 3 signs the part holding
    a call, or sometimes an empty part at the end, and refuses the next
    request if a signature is missing. Streamed text is joined back into one
    part; an empty part carrying nothing is dropped.
    """

    def __init__(self) -> None:
        self.text = ""
        self.parts: list[dict[str, Any]] = []
        self.calls: list[ToolCall] = []

    def __call__(self, chunk: genai_types.GenerateContentResponse) -> list[Any]:
        events: list[Any] = []
        for part in _parts_of(chunk):
            if part.function_call is not None:
                function_call = part.function_call
                call = ToolCall(
                    id=function_call.id or f"call_{uuid.uuid4().hex}",
                    name=function_call.name or "",
                    input=dict(function_call.args or {}),
                )
                self.calls.append(call)
                events.append(Event.ToolCall(type="tool_call", payload=call))
            elif part.text and not part.thought:
                self.text += part.text
            self._keep(part.model_dump(mode="json", exclude_none=True))
        return events

    def _keep(self, part: dict[str, Any]) -> None:
        if not part or part == {"text": ""}:
            return
        last = self.parts[-1] if self.parts else None
        if last is not None and set(last) == {"text"} and set(part) == {"text"}:
            last["text"] += part["text"]
            return
        self.parts.append(part)

    def finish(self) -> list[Any]:
        turn: dict[str, Any] = {"role": "assistant", "content": self.text}
        if self.calls:
            turn["tool_calls"] = [openai_tool_call(call) for call in self.calls]
        turn["gemini_parts"] = self.parts
        return [Event.Turn(type="turn", payload=turn)]


def delta_content_from_chunk(chunk: genai_types.GenerateContentResponse) -> str | None:
    """The text of a chunk, without the model's thoughts.

    From the parts rather than `chunk.text`, which logs a warning whenever a
    chunk holds a function call as well.
    """
    texts = [part.text for part in _parts_of(chunk) if part.text and not part.thought]
    return "".join(texts) or None


def usage_from_chunk(chunk: genai_types.GenerateContentResponse) -> Usage | None:
    """The counts each chunk carries; the last chunk's are the totals."""
    metadata = getattr(chunk, "usage_metadata", None)
    if metadata is None:
        return None
    output_counts = [
        count
        for count in (metadata.candidates_token_count, metadata.thoughts_token_count)
        if count is not None
    ]
    return Usage(
        input_tokens=uncached(metadata.prompt_token_count, metadata.cached_content_token_count),
        output_tokens=sum(output_counts) if output_counts else None,
        cache_read_tokens=metadata.cached_content_token_count,
        cache_write_tokens=None,
    )


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    """Start a `generate_content_stream` for the request."""
    contents, config = _to_messages(request)
    return await client().aio.models.generate_content_stream(
        model=request.model,
        contents=contents,
        config=config,
    )


async def produce_pydantic_models[ModelT: BaseModel](
    request: "Provider.PydanticStream.Request[ModelT]",
):
    contents, config = _to_messages(request)
    return instructor_client().create_partial(
        config=config,
        response_model=request.type,
        model=request.model,
        messages=cast(list[Msg], contents),
    )


class GoogleProvider(Provider):
    """Gemini models (`gemini...`, `learnlm...`), through the google-genai SDK."""

    PREFIXES = ("gemini", "learnlm")
    KEY = "GEMINI_API_KEY"

    @property
    def is_configured(self) -> bool:
        """Whether `GEMINI_API_KEY` is set."""
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        """Settings for a request to Gemini, in `Request.model_metadata`."""

        thinking_level: ThinkingLevelValue | None = None
        """How hard to think. None leaves it to the model."""

        max_output_tokens: int | None = None
        """The most it may produce, thinking included where that counts.

        HERE SO THAT EVERY MODEL CAN BE GIVEN THE SAME ONE. Anthropic REQUIRES
        a cap and the rest do not, so a caller that simply obeyed each API
        would be capping one vendor and not the others -- a difference between
        models that has nothing to do with the models, which is exactly what a
        study comparing them cannot have. See `MOST_TOKENS` in `llms/tutor/llm.py`.
        """


    async def try_prepare_text_stream(self, request) -> GetTextStream | None:
        """`generate_content_stream`. With tools, they are declared as
        functions, calls and the model's own parts are kept by
        `_TurnCollector`, and results go back as `_contents` describes;
        without, exactly the plain stream it always was."""
        if not self.serves(request.model):
            return None

        async def stream():
            collector = _TurnCollector() if request.tools else None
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
