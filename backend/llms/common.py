"""The shapes every provider shares: a message, a stream's chunks, and usage."""

from openai.types.chat.chat_completion_message_param import ChatCompletionMessageParam

from typing import NamedTuple

type Msg = ChatCompletionMessageParam
"""One message of a conversation, in OpenAI's Chat Completions shape, which
every provider reads (see `providers.base.Tool` for what tool use adds)."""


class Usage(NamedTuple):
    """What one request cost, as the provider counted it.

    `None` where a provider did not say. Cached input is counted apart from
    the rest because it is billed at a different rate.
    """

    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    thinking_tokens: int | None = None
    """How many of `output_tokens` were thinking, where a provider says."""
    cache_write_1h_tokens: int | None = None
    """How many of `cache_write_tokens` were written to last an hour, which
    Anthropic bills at more than the rest."""

    def merge(self, later: "Usage") -> "Usage":
        """This, with every field `later` reports taking precedence."""
        return Usage(*(b if b is not None else a for a, b in zip(self, later)))


class Chunk:
    """The payload of a stream's text chunks."""

    class Text(NamedTuple):
        """One piece of a streamed answer."""

        delta: str
        """What this chunk added."""
        accumulated_text: str
        """The whole answer so far, this chunk included."""
        i: int
        """This chunk's place in the stream, from 0."""

