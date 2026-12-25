"""Claude, through Anthropic's Messages API: `AnthropicProvider`.

Serves model ids beginning `claude`, when `CLAUDE_API_KEY` is set. Tool use
is as `base.Tool` describes; `__tests__/anthropic_tools.py` shows it against
the shapes the API streams.
"""

from ..common import Usage
from .base import Event, GetTextStream, Provider, ToolCall, openai_tool_call
from .msg_content import Part, normalize_messages, normalize_parts

from anthropic import AsyncAnthropic
from anthropic.types import (
    MessageParam,
    RawContentBlockDeltaEvent,
    RawMessageDeltaEvent,
    RawMessageStartEvent,
    RawMessageStreamEvent,
    TextDelta,
)
from dotenv import load_dotenv

from dataclasses import dataclass
import copy
import functools
import json
import os
from typing import Any, Literal, cast

load_dotenv()
api_key = os.getenv("CLAUDE_API_KEY")



@functools.cache
def client() -> AsyncAnthropic:
    """Built on first use, not on import: a deployment without this provider's key
still starts, and simply does not offer its models (`is_configured` below)."""
    return AsyncAnthropic(api_key=api_key)




SUPPORTED_IMAGE_MEDIA_TYPES = {
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
}


def _blocks_of(parts) -> list[Any]:
    """The parts as this API's blocks. Blank text is left out, and a picture it
    can't read: with either in it, it refuses the whole request."""
    blocks: list[Any] = []
    for part in parts:
        if isinstance(part, Part.Text):
            if part.text.strip():
                blocks.append({"type": "text", "text": part.text})
        elif isinstance(part, Part.UrlImage):
            blocks.append({"type": "image", "source": {"type": "url", "url": part.url}})
        elif isinstance(part, Part.DataImage):
            if part.media_type in SUPPORTED_IMAGE_MEDIA_TYPES:
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": part.media_type,
                            "data": part.data_base64,
                        },
                    }
                )
    return blocks


def _uses_tools(messages) -> bool:
    return any(
        m.get("role") == "tool" or m.get("tool_calls") or m.get("anthropic_content")
        for m in messages
    )


def _to_tool_messages(request: "Provider.TextStream.Request") -> list[MessageParam]:
    """A conversation that has tool calls in it, in this API's shape.

    The messages are OpenAI's, as everywhere in this package, with one
    addition: an assistant message may carry `anthropic_content`, the blocks
    this API itself produced (see `Event.Turn`), which are sent back exactly
    -- thinking and its signature included, which this API requires -- but for
    text that is blank, which it says between calls and refuses to be told. One
    without them (another provider's turn) is rebuilt from its text and
    `tool_calls`; any other provider's own record on it is ignored.

    Every `tool` message after an assistant turn is gathered into ONE user
    message of `tool_result` blocks, which is the only shape accepted. A
    result's pictures go inside its block, and `is_error` is this API's own.
    """
    out: list[dict[str, Any]] = []
    for message in request.messages:
        role = message.get("role")
        if role in ("system", "developer"):
            continue
        if role == "tool":
            content = message.get("content")
            result_blocks = _blocks_of(normalize_parts(content)) or [
                {"type": "text", "text": "(nothing)"}
            ]
            block = {
                "type": "tool_result",
                "tool_use_id": message.get("tool_call_id"),
                "content": result_blocks,
            }
            if message.get("is_error"):
                block["is_error"] = True
            if out and out[-1]["role"] == "user" and out[-1].get("_results"):
                out[-1]["content"].append(block)
            else:
                out.append({"role": "user", "content": [block], "_results": True})
            continue
        if role == "assistant":
            native = message.get("anthropic_content")
            if native:
                # A deep copy, because `_mark_cacheable` writes into it. See
                # `test_the_cache_marks_never_reach_the_turn_the_caller_holds`.
                said = [block for block in native if block.get("type") != "text" or block.get("text", "").strip()]
                if said:
                    out.append({"role": "assistant", "content": copy.deepcopy(said)})
                continue
            blocks = _blocks_of(normalize_parts(message.get("content")))
            for call in message.get("tool_calls") or []:
                function = call.get("function", {})
                arguments = function.get("arguments") or "{}"
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": call.get("id"),
                        "name": function.get("name"),
                        "input": json.loads(arguments) if isinstance(arguments, str) else arguments,
                    }
                )
            if blocks:
                out.append({"role": "assistant", "content": blocks})
            continue
        blocks = _blocks_of(normalize_parts(message.get("content")))
        if not blocks:
            continue
        # Text right after tool results belongs in the same user message.
        if out and out[-1]["role"] == "user" and out[-1].get("_results"):
            out[-1]["content"].extend(blocks)
        else:
            out.append({"role": "user", "content": blocks})
    for message in out:
        message.pop("_results", None)
    return cast(list[MessageParam], out)


def _to_messages(request: "Provider.TextStream.Request", cache_prefix: bool = False):
    system_prompt, plain_messages = normalize_messages(request.messages)
    messages: list[MessageParam] = []
    if _uses_tools(request.messages):
        messages = _to_tool_messages(request)
        plain_messages = []

    for message in plain_messages:
        blocks: list[Any] = []
        for part in message.parts:
            if isinstance(part, Part.Text):
                if part.text.strip():
                    blocks.append({"type": "text", "text": part.text})
                continue

            if isinstance(part, Part.UrlImage):
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "url",
                            "url": part.url,
                        },
                    }
                )
                continue

            if isinstance(part, Part.DataImage):
                if part.media_type not in SUPPORTED_IMAGE_MEDIA_TYPES:
                    continue
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": part.media_type,
                            "data": part.data_base64,
                        },
                    }
                )

        if blocks:
            messages.append(
                cast(
                    MessageParam,
                    {
                        "role": message.role,
                        "content": blocks,
                    },
                )
            )

    if not cache_prefix:
        return system_prompt, messages

    _mark_cacheable(messages)
    system: str | list[Any] = system_prompt
    if system_prompt:
        system = [
            {
                "type": "text",
                "text": system_prompt,
                "cache_control": {"type": "ephemeral", "ttl": SYSTEM_CACHE_TTL},
            }
        ]
    return system, messages


SYSTEM_CACHE_TTL = "1h"
"""How long the tools and the system prompt are kept once written. The
messages' marks say nothing, which is five minutes.

AN HOUR, because these are the same bytes for everybody in an activity: one
student's quiet five minutes is another's question, but a class's homework
evening has gaps longer than that, and each would write the whole prefix
again. An hour's write costs 2x the input price against 1.25x, and every read
starts the hour over, so it is paid back by the second read it saves. A
conversation is one person's, read again within minutes or not at all, so an
hour there costs more than it saves. (Over a simulated semester of 300
students: the system prompt at an hour cost 9% less than at five minutes, and
both at an hour 3% less.)

A longer life must come before a shorter one in the request, and it does: the
system prompt is before every message."""


def _mark_cacheable(messages: list[MessageParam]) -> None:
    """Cache breakpoints on the last block of the final message, and of the
    one before it.

    THE ONE BEFORE is where the conversation so far ends, which the next
    QUESTION repeats verbatim: what the final message carries -- the screen,
    the files -- is not sent again with it (`conversation.build_prompt`).

    THE FINAL ONE is for the next ROUND of the same question, which repeats
    all of this and adds the calls and their results. Without it a round's new
    text is paid for twice: as plain input now, and as the cache write the
    next round makes of it. A question answered in one round pays a quarter
    more for its final message and never reads it back, so this pays once about
    a fifth of questions take a second round (`tutor-reading.sh` says how many do).

    With the system prompt's that is three marks, of the four the API takes.
    """
    for message in messages[-2:]:
        blocks = cast(list[dict[str, Any]], message["content"])
        blocks[-1]["cache_control"] = {"type": "ephemeral"}


class _TurnCollector:
    """Rebuilds the assistant's content blocks from the stream, so that tool
    calls come out whole and the turn can be sent back verbatim.

    A call is whole at its block's `content_block_stop`, its input having
    arrived as fragments of JSON (`input_json_delta`), and is yielded then.
    The turn is yielded at `message_stop`: the assistant's message, its calls
    in OpenAI's shape for anybody, and the blocks themselves in
    `anthropic_content` for this API, which with thinking on refuses a
    conversation whose earlier turns lost any block -- or a signature.
    """

    def __init__(self) -> None:
        self.blocks: list[dict[str, Any]] = []
        self.partial_json: dict[int, str] = {}

    def __call__(self, chunk: RawMessageStreamEvent) -> list[Any]:
        kind = getattr(chunk, "type", None)
        if kind == "content_block_start":
            block = chunk.content_block.model_dump(exclude_none=True)  # type: ignore[union-attr]
            if block.get("type") == "tool_use":
                block["input"] = {}
                self.partial_json[chunk.index] = ""  # type: ignore[union-attr]
            if block.get("type") == "text":
                block.pop("citations", None)
            while len(self.blocks) <= chunk.index:  # type: ignore[union-attr]
                self.blocks.append({})
            self.blocks[chunk.index] = block  # type: ignore[union-attr]
            return []
        if kind == "content_block_delta":
            index = chunk.index  # type: ignore[union-attr]
            delta: Any = chunk.delta  # type: ignore[union-attr]
            block = self.blocks[index]
            match delta.type:
                case "text_delta":
                    block["text"] = block.get("text", "") + delta.text
                case "thinking_delta":
                    block["thinking"] = block.get("thinking", "") + delta.thinking
                case "signature_delta":
                    block["signature"] = delta.signature
                case "input_json_delta":
                    self.partial_json[index] += delta.partial_json
            return []
        if kind == "content_block_stop":
            index = chunk.index  # type: ignore[union-attr]
            block = self.blocks[index]
            if block.get("type") == "tool_use":
                raw = self.partial_json.pop(index, "")
                block["input"] = json.loads(raw) if raw.strip() else {}
                return [
                    Event.ToolCall(
                        type="tool_call",
                        payload=ToolCall(id=block["id"], name=block["name"], input=block["input"]),
                    )
                ]
            return []
        if kind == "message_stop":
            blocks = [b for b in self.blocks if b]
            calls = [
                openai_tool_call(ToolCall(id=b["id"], name=b["name"], input=b["input"]))
                for b in blocks
                if b.get("type") == "tool_use"
            ]
            return [
                Event.Turn(
                    type="turn",
                    payload={
                        "role": "assistant",
                        "content": "".join(b.get("text", "") for b in blocks if b.get("type") == "text"),
                        **({"tool_calls": calls} if calls else {}),
                        "anthropic_content": blocks,
                    },
                )
            ]
        return []


def delta_content_from_chunk(chunk: RawMessageStreamEvent) -> str | None:
    """The answer's text in an event, if it carries any. Thinking is not text."""
    if not isinstance(chunk, RawContentBlockDeltaEvent):
        return None

    if not isinstance(chunk.delta, TextDelta):
        return None

    if not chunk.delta.text:
        return None

    return chunk.delta.text


def _thinking_from_metadata(
    metadata: "AnthropicProvider.ModelMetadata | None",
) -> dict[str, Any]:
    """How hard to think, in the shape this API takes it.

    An effort means adaptive thinking at that effort: the current models refuse
    `thinking.type.enabled` with a token budget, and decide for themselves
    whether a question is worth thinking about.

    `thinking=False` means switched off, and it has to be SAID: leaving the
    argument out is not the floor on current models -- Sonnet 5 and later
    think adaptively by default, at their own effort, and bill for it.

    Nothing at all when nobody said anything, which leaves the API to its
    default. That is a real setting a caller may want kept exactly as it is.
    """
    if metadata is None:
        return {}

    if metadata.effort is not None:
        return {
            "thinking": {"type": "adaptive"},
            "output_config": {"effort": metadata.effort},
        }

    if metadata.thinking is False:
        return {"thinking": {"type": "disabled"}}

    if metadata.thinking is True:
        return {"thinking": {"type": "adaptive"}}

    return {}


def usage_from_chunk(chunk: RawMessageStreamEvent) -> Usage | None:
    """The counts this API reports at the start and again at the end.

    The start carries the input side, the end the output side and, on current
    models, the input side again; later values take precedence when merged.
    """
    if isinstance(chunk, RawMessageStartEvent):
        usage = chunk.message.usage
    elif isinstance(chunk, RawMessageDeltaEvent):
        usage = chunk.usage
    else:
        return None
    return Usage(
        input_tokens=getattr(usage, "input_tokens", None),
        output_tokens=getattr(usage, "output_tokens", None),
        cache_read_tokens=getattr(usage, "cache_read_input_tokens", None),
        cache_write_tokens=getattr(usage, "cache_creation_input_tokens", None),
        # Newer than the installed SDK's types, which keep a field they do
        # not know as plain JSON.
        thinking_tokens=_field(getattr(usage, "output_tokens_details", None), "thinking_tokens"),
        cache_write_1h_tokens=_field(getattr(usage, "cache_creation", None), "ephemeral_1h_input_tokens"),
    )


def _field(value: Any, name: str) -> Any:
    return value.get(name) if isinstance(value, dict) else getattr(value, name, None)


async def produce_raw_chunks(request: "Provider.TextStream.Request"):
    """Start a streamed `messages.create` for the request."""
    anthropic_metadata = Provider.model_metadata(
        request, AnthropicProvider.ModelMetadata
    )
    system_prompt, messages = _to_messages(
        request,
        cache_prefix=anthropic_metadata is not None and anthropic_metadata.cache_prefix,
    )
    max_tokens = (
        anthropic_metadata.max_tokens
        if anthropic_metadata and anthropic_metadata.max_tokens is not None
        else 4096
    )

    create_args = {
        "model": request.model,
        "messages": messages,
        "max_tokens": max_tokens,
        "stream": True,
        **_thinking_from_metadata(anthropic_metadata),
    }
    if system_prompt:
        create_args["system"] = system_prompt
    if request.tools:
        create_args["tools"] = [
            {"name": t.name, "description": t.description, "input_schema": t.input_schema}
            for t in request.tools
        ]
        is_caching = anthropic_metadata is not None and anthropic_metadata.cache_prefix
        if request.tool_choice == "none" or (request.tool_choice == "avoid" and not is_caching):
            create_args["tool_choice"] = {"type": "none"}

    return await client().messages.create(**create_args)




class AnthropicProvider(Provider):
    """Claude models (`claude...`), through Anthropic's Messages API."""

    PREFIXES = ("claude",)
    KEY = "CLAUDE_API_KEY"

    @property
    def is_configured(self) -> bool:
        """Whether `CLAUDE_API_KEY` is set."""
        return bool(api_key)

    @dataclass(frozen=True, kw_only=True)
    class ModelMetadata:
        """Settings for a request to Claude, in `Request.model_metadata`.
        Without one: no thinking said, no cache marks, 4096 tokens at most."""

        max_tokens: int | None = None
        """The cap on everything the model produces -- and on these models
        thinking is part of that, so a caller raising `effort` should raise
        this with it or watch the answer end mid-sentence."""

        thinking: bool | None = None
        """Whether the model may think, when `effort` does not already say.

        `None` says nothing and leaves it to the API -- adaptive thinking at
        the model's own effort on current models. `False` switches it off,
        which has to be said to happen. `True` asks for adaptive thinking at
        the model's own effort, which an `effort` implies on its own.
        """

        effort: Literal["low", "medium", "high", "xhigh", "max"] | None = None
        """How much work the model should put in, when it is to think.

        NO `none` AND NO `minimal` IN THIS UNION, which is the API's own list
        rather than a choice made here: it accepts exactly these five. Not
        thinking at all is `thinking=False` above, not a sixth word here.
        """

        cache_prefix: bool = False
        """Whether to mark the prompt for this API's cache.

        Off by default because a cache write costs more than a plain read and
        only pays off when the same prefix comes back. On, the system prompt,
        the conversation before the final message and the final message are
        marked -- see `_to_messages` and `_mark_cacheable` -- so a caller that
        keeps them stable from one request to the next pays a fraction for
        them after the first.
        """

    async def try_prepare_text_stream(self, request) -> GetTextStream | None:
        if not self.serves(request.model):
            return None

        async def stream():
            return Provider.TextStream.FromChunks(
                request,
                raw_chunk_producer=produce_raw_chunks,
                delta_content_from_chunk=delta_content_from_chunk,
                usage_from_chunk=usage_from_chunk,
                # Only when tools are offered, so a plain question streams
                # exactly as it always has.
                events_from_chunk=_TurnCollector() if request.tools else None,
            )

        return stream

