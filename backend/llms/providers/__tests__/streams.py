"""What every provider's text stream promises, whatever the vendor:
`Provider.TextStream.FromChunks` (the order of events, interrupts, errors and
usage) and `Provider.TextStream.Select` (which provider answers, and the
fallback model).

No vendor at all: the raw chunks are plain strings, and the providers are
stand-ins that serve whatever model they are told to.
"""

from __future__ import annotations

from typing import Any, AsyncIterator, Callable, Sequence

import pytest

from llms.common import Usage
from llms.providers.base import Event, GetTextStream, Provider, ToolCall

TURN = {"role": "assistant", "content": "hi there"}


def _request(**overrides: Any) -> Provider.TextStream.Request:
    return Provider.TextStream.Request(
        **{"messages": [{"role": "user", "content": "hi"}], "model": "stub", **overrides}
    )


def _chunks(*pieces: str | Exception) -> Callable[[Any], Any]:
    """A raw stream of these strings, raising where an exception is given."""

    async def produce(_: Any) -> AsyncIterator[str]:
        async def stream() -> AsyncIterator[str]:
            for one in pieces:
                if isinstance(one, Exception):
                    raise one
                yield one

        return stream()

    return produce


async def _collected(request: Provider.TextStream.Request, *pieces: str | Exception, **hooks: Any) -> list[Any]:
    stream = Provider.TextStream.FromChunks(
        request,
        raw_chunk_producer=_chunks(*pieces),
        delta_content_from_chunk=lambda chunk: chunk or None,
        **hooks,
    )
    return await Provider.TextStream.Collect(stream)


def _kinds(items: list[Any]) -> list[str]:
    return [event.type for event in items]


# -- FromChunks -------------------------------------------------------------------------


async def test_each_delta_comes_with_the_text_so_far_and_its_place():
    items = await _collected(_request(), "Hel", "", "lo")
    assert [event.payload for event in items] == [
        ("Hel", "Hel", 0),
        ("lo", "Hello", 1),
    ]


async def test_the_turn_comes_once_the_stream_has_run_out():
    """`events_at_end` is for what is known only at the end: a call whose
    arguments came in pieces, or the turn as a whole."""
    turn = Event.Turn(type="turn", payload=TURN)
    items = await _collected(_request(), "hi", " there", events_at_end=lambda: [turn])
    assert _kinds(items) == ["chunk", "chunk", "turn"]


async def test_an_interrupted_stream_stops_at_once_and_has_no_turn():
    """A turn after an interrupt would be a half-said message presented as
    the whole of one."""
    checks = []

    def interrupt() -> bool:
        checks.append(True)
        return len(checks) > 1

    items = await _collected(
        _request(interrupt=interrupt),
        "one",
        "two",
        "three",
        events_at_end=lambda: [Event.Turn(type="turn", payload=TURN)],
    )
    assert _kinds(items) == ["chunk"]


async def test_a_failing_stream_ends_in_an_error_without_a_turn_and_has_said_its_usage():
    """What was counted before the failure was still billed."""
    usage = Usage(input_tokens=10, output_tokens=2)
    items = await _collected(
        _request(),
        "partial",
        RuntimeError("the connection dropped"),
        usage_from_chunk=lambda chunk: usage,
        events_at_end=lambda: [Event.Turn(type="turn", payload=TURN)],
    )
    assert _kinds(items) == ["usage", "chunk", "error"]
    assert items[0].payload == usage
    assert str(items[-1].payload) == "the connection dropped"


async def test_usage_is_merged_across_chunks_and_said_whenever_it_changes():
    """Vendors count in pieces: input at the start, output at the end. A
    later count of a field replaces an earlier one. Said as it is known, so
    that whoever stops reading halfway knows what the prompt cost."""
    counts = {
        "a": Usage(input_tokens=90, output_tokens=1),
        "b": Usage(output_tokens=12, cache_read_tokens=40),
    }
    items = await _collected(_request(), "a", "a", "b", usage_from_chunk=lambda chunk: counts.get(chunk))
    assert _kinds(items) == ["usage", "chunk", "chunk", "usage", "chunk"]
    assert items[0].payload == counts["a"]
    assert items[3].payload == Usage(input_tokens=90, output_tokens=12, cache_read_tokens=40)


async def test_events_from_a_chunk_come_before_its_text():
    call = ToolCall(id="c1", name="weather", input={"city": "Paris"})
    items = await _collected(
        _request(),
        "said",
        events_from_chunk=lambda chunk: [Event.ToolCall(type="tool_call", payload=call)],
    )
    assert _kinds(items) == ["tool_call", "chunk"]


# -- Select -----------------------------------------------------------------------------


class _Serving(Provider):
    """A provider that serves `models`, and counts the streams it starts."""

    def __init__(self, *models: str, reply: str = "") -> None:
        self.models = models
        self.reply = reply
        self.started_models: list[str] = []

    async def try_prepare_text_stream(self, request: Any) -> GetTextStream | None:
        if request.model not in self.models:
            return None

        async def start():
            self.started_models.append(request.model)
            return Provider.TextStream.FromChunks(
                request,
                raw_chunk_producer=_chunks(self.reply),
                delta_content_from_chunk=lambda chunk: chunk or None,
            )

        return start

    async def try_prepare_pydantic_stream(self, request: Any) -> Any:
        return None


async def _answer(request: Provider.TextStream.Request, providers: Sequence[Provider]) -> str:
    stream = await Provider.TextStream.Select(request, *providers)
    events = await Provider.TextStream.Collect(stream)
    texts = [event for event in events if isinstance(event, Event.Text)]
    assert texts == events, events  # nothing but text
    return "".join(event.payload.delta for event in texts)


async def test_the_first_provider_that_serves_the_model_answers_and_no_other_starts():
    first, second = _Serving("m", reply="first"), _Serving("m", reply="second")
    assert await _answer(_request(model="m"), [first, second]) == "first"
    assert (first.started_models, second.started_models) == (["m"], [])


async def test_a_model_nobody_serves_is_asked_of_the_fallback_model_once():
    fallback_provider = _Serving("fallback", reply="from the fallback")
    request = _request(model="gone", fallback_model="fallback")
    assert await _answer(request, [fallback_provider]) == "from the fallback"

    unserved_request = _request(model="gone", fallback_model="gone too")
    with pytest.raises(ValueError, match="No provider accepted model=gone too"):
        await Provider.TextStream.Select(unserved_request, fallback_provider)
