from .utils import compute_delta

"""The shapes every provider shares: a message, a stream's chunks, and usage."""

from openai.types.chat.chat_completion_message_param import ChatCompletionMessageParam
from pydantic import BaseModel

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

    def merged(self, later: "Usage") -> "Usage":
        """This, with every field `later` reports taking precedence."""
        return Usage(*(b if b is not None else a for a, b in zip(self, later)))


class Chunk:
    """The payloads of a stream's chunks: `Text`, or `Pydantic` for a
    structured answer."""

    class Text(NamedTuple):
        """One piece of a streamed answer."""

        delta: str
        """What this chunk added."""
        accumulated_text: str
        """The whole answer so far, this chunk included."""
        i: int
        """This chunk's place in the stream, from 0."""

    class Pydantic[ModelT: BaseModel](NamedTuple):
        """One step of a structured answer as it fills in."""

        current: ModelT
        """The model as it stands after this chunk."""
        previous: ModelT | None
        """As it stood before, or None for the first chunk."""
        i: int
        """This chunk's place in the stream, from 0."""

        def compute_delta(self) -> dict[str, object]:
            """The fields that changed since `previous`, nested as in the
            model: empty when none did, and the whole model for the first
            chunk. A list that changed is given whole. See
            `utils.compute_delta`."""
            if self.previous is None:
                return self.current.model_dump(mode="python")

            current_dump = self.current.model_dump(mode="python")
            previous_dump = self.previous.model_dump(mode="python")
            delta_obj = compute_delta(current_dump, previous_dump)
            return delta_obj if isinstance(delta_obj, dict) else {}
