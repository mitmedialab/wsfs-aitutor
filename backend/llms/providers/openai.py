"""OpenAI's models: `OpenAIProvider`.

Serves model ids beginning `gpt`, when `OPENAI_API_KEY` is set. Chat
Completions for a plain conversation; the Responses API once tools are in it
(see the section on tools below). `__tests__/openai_tools.py` shows both.
"""

from ..common import Msg, Usage
from .base import (
    Event,
    GetTextStream,
    Provider,
    Tool,
    ToolCall,
    call_arguments,
    openai_tool_call,
    uses_tools,
    uncached,
)
from .msg_content import Part, extract_text, normalize_parts

from dotenv import load_dotenv
from openai import AsyncOpenAI
from openai.types.chat.chat_completion_chunk import ChatCompletionChunk

from dataclasses import dataclass
import functools
import json
import os
import re
from typing import Any, Literal, Sequence

load_dotenv()
api_key = os.getenv("OPENAI_API_KEY")



@functools.cache
def client() -> AsyncOpenAI:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`is_configured` below)."""
    return AsyncOpenAI(api_key=api_key)




def delta_content_from_chunk(chunk: ChatCompletionChunk) -> str | None:
    """The text in a Chat Completions chunk, if it carries any. May be empty."""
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
    usage = getattr(chunk, "usage", None)
    if usage is None:
        return None
    details = getattr(usage, "prompt_tokens_details", None)
    read, written = getattr(details, "cached_tokens", None), getattr(details, "cache_write_tokens", None)
    return Usage(
        input_tokens=uncached(getattr(usage, "prompt_tokens", None), read, written),
        output_tokens=getattr(usage, "completion_tokens", None),
        cache_read_tokens=read,
        cache_write_tokens=written,
        thinking_tokens=getattr(getattr(usage, "completion_tokens_details", None), "reasoning_tokens", None),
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


# -- tools: the Responses API --------------------------------------------------------
#
# WHY A SECOND API FOR TOOLS. Chat Completions refuses function tools from a
# current model that is asked to reason -- gpt-5.6 answers "Function tools
# with reasoning_effort are not supported ... use /v1/responses or set
# reasoning_effort to 'none'" -- and the tutor offers every thinking level
# with tools. So a conversation with tools in it goes to the Responses API,
# and one without stays on Chat Completions exactly as it always was.
#
# STATELESS, LIKE EVERY OTHER PROVIDER HERE: `store=False`, so nothing is kept
# at OpenAI between rounds, and the model's reasoning comes back encrypted
# (`reasoning.encrypted_content`) inside the turn, to be sent back with it.


def response_tools(tools: Sequence[Tool]) -> list[dict[str, Any]]:
    """Ours, as the Responses API takes them -- flat, and NOT STRICT: strict is
    this API's default, and it would refuse any schema with an optional
    property, which is most of ours."""
    return [
        {
            "type": "function",
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.input_schema,
            "strict": False,
        }
        for tool in tools
    ]


def response_input(messages: Sequence[Msg]) -> list[dict[str, Any]]:
    """The conversation as the Responses API's input items.

    The messages are OpenAI's chat messages, as everywhere in this package:

      * System, developer and user messages keep their roles; parts become
        `input_text` and `input_image`.
      * An assistant message that carries `openai_output` -- the items this
        API itself produced (see `ResponseCollector`) -- goes back as exactly
        those: its reasoning, encrypted, then its text and calls. One without
        (another provider's turn) is rebuilt from its text and `tool_calls`
        as a message and `function_call` items.
      * Each `tool` message becomes a `function_call_output` for its call's
        `call_id`: its text, or its text and pictures as parts. There is no
        error flag; a result that failed says so in its text.
    """
    items: list[dict[str, Any]] = []
    for message in messages:
        role = message.get("role")
        content = message.get("content")
        if role == "tool":
            text = extract_text(content) or "(nothing)"
            if message.get("is_error"):
                text = f"ERROR: {text}"
            pictures = [_input_part(part) for part in normalize_parts(content)]
            pictures = [part for part in pictures if part["type"] == "input_image"]
            items.append(
                {
                    "type": "function_call_output",
                    "call_id": message.get("tool_call_id"),
                    "output": [{"type": "input_text", "text": text}, *pictures] if pictures else text,
                }
            )
            continue
        if role == "assistant":
            native = message.get("openai_output")
            if native:
                items.extend(native)
                continue
            text = extract_text(content)
            if text:
                items.append({"role": "assistant", "content": text})
            for call in message.get("tool_calls") or []:
                function = call.get("function", {})
                arguments = function.get("arguments")
                items.append(
                    {
                        "type": "function_call",
                        "call_id": call.get("id"),
                        "name": function.get("name"),
                        "arguments": arguments if isinstance(arguments, str) else json.dumps(arguments or {}),
                    }
                )
            continue
        if isinstance(content, str):
            if content:
                items.append({"role": role, "content": content})
            continue
        parts = [_input_part(part) for part in normalize_parts(content)]
        if parts:
            items.append({"role": role, "content": parts})
    return items


def _input_part(part: Any) -> dict[str, Any]:
    if isinstance(part, Part.DataImage):
        return {"type": "input_image", "image_url": f"data:{part.media_type};base64,{part.data_base64}"}
    if isinstance(part, Part.UrlImage):
        return {"type": "input_image", "image_url": part.url}
    return {"type": "input_text", "text": part.text}


class ResponseCollector:
    """The calls and the turn, from a Responses API stream.

    The model's output is a list of ITEMS -- reasoning, a message, function
    calls -- each finished at its `response.output_item.done`. A
    `function_call` item is a whole call then, its `call_id` the id a result
    answers; it is yielded at once. At the end of the stream the turn is
    yielded, every item in `openai_output` as it came, to go back verbatim:
    the reasoning in it is what lets the model carry on where it left off.
    """

    def __init__(self) -> None:
        self.text = ""
        self.items: dict[int, dict[str, Any]] = {}
        self.calls: list[ToolCall] = []

    def __call__(self, event: Any) -> list[Any]:
        kind = getattr(event, "type", None)
        if kind == "response.output_text.delta":
            self.text += event.delta
            return []
        if kind == "response.output_item.done":
            item = event.item.model_dump(exclude_none=True)
            self.items[event.output_index] = item
            if item.get("type") != "function_call":
                return []
            call = ToolCall(
                id=item["call_id"], name=item["name"], input=call_arguments(item.get("arguments", ""))
            )
            self.calls.append(call)
            return [Event.ToolCall(type="tool_call", payload=call)]
        return []

    def finish(self) -> list[Any]:
        """The turn, with every output item in `openai_output` in order."""
        turn: dict[str, Any] = {"role": "assistant", "content": self.text}
        if self.calls:
            turn["tool_calls"] = [openai_tool_call(call) for call in self.calls]
        turn["openai_output"] = [self.items[index] for index in sorted(self.items)]
        return [Event.Turn(type="turn", payload=turn)]


def delta_content_from_event(event: Any) -> str | None:
    """The text of a Responses API event: only `response.output_text.delta`
    carries any. Errors are raised here, so that the stream ends in one."""
    kind = getattr(event, "type", None)
    if kind == "response.output_text.delta":
        return event.delta or None
    if kind == "error":
        raise RuntimeError(f"OpenAI: {event.message}")
    if kind == "response.failed":
        error = getattr(event.response, "error", None)
        raise RuntimeError(f"OpenAI: {getattr(error, 'message', None) or 'the response failed'}")
    return None


def usage_from_event(event: Any) -> Usage | None:
    """The counts on the finished response."""
    if getattr(event, "type", None) not in ("response.completed", "response.incomplete"):
        return None
    usage = getattr(event.response, "usage", None)
    if usage is None:
        return None
    details = getattr(usage, "input_tokens_details", None)
    read, written = getattr(details, "cached_tokens", None), getattr(details, "cache_write_tokens", None)
    return Usage(
        input_tokens=uncached(usage.input_tokens, read, written),
        output_tokens=usage.output_tokens,
        cache_read_tokens=read,
        cache_write_tokens=written,
        thinking_tokens=getattr(getattr(usage, "output_tokens_details", None), "reasoning_tokens", None),
    )


def _takes_cache_breakpoints(model: str) -> bool:
    """Whether `model` caches by breakpoint: gpt-5.6 and later."""
    version = re.match(r"gpt-(\d+)(?:\.(\d+))?", model)
    return version is not None and (int(version[1]), int(version[2] or 0)) >= (5, 6)


def mark_reusable(items: list[dict[str, Any]]) -> None:
    """Cache breakpoints, in place, where a later request repeats what came before.

    FROM GPT-5.6 ON, A PREFIX IS CACHED ONLY UP TO A BREAKPOINT, and by itself
    the API makes one, at the end of the latest message. A question's last
    message holds the screen and the files, which the next question does not
    repeat, so that one serves this question's own rounds and nothing after
    them: every question would pay a cache write, 1.25x the input price, on
    all of its prompt. So three more:

      * the end of the instructions, which a class shares;
      * the last two questions already asked. Two, so that the one the last
        request wrote is still marked in this one. The questions and not their
        answers: an assistant's message takes no breakpoint.

    With the API's own that is four, the most a request may write.

    BY OPENAI'S DOCUMENTATION, NOT BY MEASUREMENT: `prompt_cache_options` and
    `prompt_cache_breakpoint` in its Python SDK (`types/responses/
    response_create_params.py`), read 2026-12-23. TUTOR.md, "What the cache
    is told to keep", says how to see it work with a key.
    """
    system = [at for at, item in enumerate(items) if item.get("role") in ("system", "developer")]
    asked = [at for at, item in enumerate(items) if item.get("role") == "user"]
    for at in (*system[-1:], *asked[:-1][-2:]):
        content = items[at]["content"]
        parts = [{"type": "input_text", "text": content}] if isinstance(content, str) else content
        last = {**parts[-1], "prompt_cache_breakpoint": {"mode": "explicit"}}
        items[at] = {**items[at], "content": [*parts[:-1], last]}


async def produce_response_events(request: "Provider.TextStream.Request"):
    """Start a streamed `responses.create`, storing nothing at OpenAI."""
    metadata = Provider.model_metadata(request, OpenAIProvider.ModelMetadata)
    items = response_input(request.messages)
    if _takes_cache_breakpoints(request.model):
        mark_reusable(items)
    args: dict[str, Any] = {
        "model": request.model,
        "input": items,
        "stream": True,
        "store": False,
        "include": ["reasoning.encrypted_content"],
    }
    if request.tools:
        args["tools"] = response_tools(request.tools)
        if request.tool_choice != "auto":
            args["tool_choice"] = "none"
    if metadata is not None and metadata.reasoning_effort is not None:
        args["reasoning"] = {"effort": metadata.reasoning_effort}
    if metadata is not None and metadata.max_completion_tokens is not None:
        args["max_output_tokens"] = metadata.max_completion_tokens
    return await client().responses.create(**args)


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    """Start a streamed `chat.completions.create`, with usage on its last chunk."""
    return await client().chat.completions.create(
        model=request.model,
        messages=request.messages,
        stream=True,
        stream_options={"include_usage": True},
        **_arguments_from_metadata(
            Provider.model_metadata(request, OpenAIProvider.ModelMetadata)
        ),
    )




class OpenAIProvider(Provider):
    """OpenAI's models (`gpt...`): Chat Completions, or the Responses API once
    the conversation has tools in it."""

    PREFIXES = ("gpt",)
    KEY = "OPENAI_API_KEY"

    @property
    def is_configured(self) -> bool:
        """Whether `OPENAI_API_KEY` is set."""
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        """Settings for a request to OpenAI, in `Request.model_metadata`.
        A setting left as None is not sent at all."""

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

    async def try_prepare_text_stream(self, request) -> GetTextStream | None:
        """Chat Completions, streamed, exactly as it always was -- unless the
        conversation has tools in it, offered or already used. Then the
        Responses API, which takes them at every reasoning effort (see
        `response_input` for how the turn and results go back, and
        `ResponseCollector` for how calls come out)."""
        if not self.serves(request.model):
            return None

        async def stream():
            if not request.tools and not uses_tools(request.messages):
                return Provider.TextStream.FromChunks(
                    request,
                    raw_chunk_producer=produce_raw_chunks,
                    delta_content_from_chunk=delta_content_from_chunk,
                    usage_from_chunk=usage_from_chunk,
                )
            collector = ResponseCollector() if request.tools else None
            return Provider.TextStream.FromChunks(
                request,
                raw_chunk_producer=produce_response_events,
                delta_content_from_chunk=delta_content_from_event,
                usage_from_chunk=usage_from_event,
                events_from_chunk=collector,
                events_at_end=collector.finish if collector else None,
            )

        return stream

