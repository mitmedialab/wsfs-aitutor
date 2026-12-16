"""How an answer is produced, kept and written down: `Tutoring` and the
`Generation` it runs, behind the routes that ask and hear.

No model and no database: the tutor says what each test scripts, the clocks
move when the script says so, and `record` keeps the `Finished` it is handed.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator, Sequence

import pytest

from llms.providers.base import ToolCall
from llms.tutor import tutor as tutoring
from llms.tutor.tutor import KEPT_AFTER_FINISHING, Finished, Said, Tutoring, Usage

ASKED = [Said(role="user", text="Why does this loop never end?")]


@dataclass
class Tick:
    """In a script: this many seconds pass before the next piece."""

    seconds: float


class _Clock:
    """A monotonic clock that moves only when a script says so."""

    def __init__(self) -> None:
        self.at = 0.0

    def __call__(self) -> float:
        return self.at


class _Wall:
    """A wall clock that moves only when a test says so."""

    def __init__(self) -> None:
        self.at = datetime(2026, 1, 5, 9, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        return self.at


class _Scripted:
    """A tutor that answers with its script, whatever it is asked.

    A script is strings and `Usage` to say, `Tick`s to let time pass, and
    an exception to fail with. `converse` (the tool loop) asks `round` for
    each round's script, given the tools offered.
    """

    model = "default-model"

    def __init__(self, *script: Any, clock: _Clock | None = None, rounds: Any = None) -> None:
        self.script = script
        self.clock = clock or _Clock()
        self.rounds = rounds
        self.conversed: list[tuple[list[Any], Sequence[Any]]] = []

    def level(self, model: str | None = None) -> str:
        return "low" if model == "other-model" else "default"

    def messages(self, said: Sequence[Said]) -> list[Any]:
        return [{"role": one.role, "content": one.text} for one in said]

    async def _said(self, script: Sequence[Any]) -> AsyncIterator[Any]:
        for piece in script:
            if isinstance(piece, Tick):
                self.clock.at += piece.seconds
            elif isinstance(piece, Exception):
                raise piece
            else:
                yield piece

    def answer(self, said: Sequence[Said], model: str | None = None, thinking: Any = None) -> AsyncIterator[Any]:
        return self._said(self.script)

    def converse(self, messages: list[Any], offered: Sequence[Any], model: Any, thinking: Any) -> AsyncIterator[Any]:
        self.conversed.append((list(messages), offered))
        return self._said(self.rounds(offered))


class _Recorded:
    """`record`, keeping what it was handed."""

    def __init__(self) -> None:
        self.finished: asyncio.Future[Finished] = asyncio.get_running_loop().create_future()

    async def __call__(self, finished: Finished) -> None:
        self.finished.set_result(finished)

    async def wait(self) -> Finished:
        return await asyncio.wait_for(self.finished, 5)


async def _heard(tutoring: Tutoring, token: str) -> list[Any]:
    generation = tutoring.claim(token)
    assert generation is not None
    return [piece async for piece in generation.follow()]


# -- one answer ------------------------------------------------------------------------


async def test_a_listener_who_attaches_after_the_end_still_hears_all_of_it():
    """The answer is kept, not queued. The request that asks returns before
    anybody listens, so attaching late is the ordinary case, and a second
    listener hears the same."""
    answering, recorded = Tutoring(_Scripted("It ", "never ", "ends."), now=_Wall()), _Recorded()
    token = answering.start(ASKED, recorded)
    await recorded.wait()

    assert await _heard(answering, token) == ["It ", "never ", "ends."]
    assert await _heard(answering, token) == ["It ", "never ", "ends."]


async def test_a_token_names_its_answer_until_the_answer_is_old():
    """Not single-use: a page that reloaded mid-answer picks it up again. Kept
    for `KEPT_AFTER_FINISHING` after it ends; forgotten when the next answer
    starts after that."""
    wall = _Wall()
    answering, recorded = Tutoring(_Scripted("Hi."), now=wall), _Recorded()
    token = answering.start(ASKED, recorded)
    await recorded.wait()
    assert answering.claim(token) is not None
    assert answering.claim(token) is answering.claim(token)

    wall.at += KEPT_AFTER_FINISHING - timedelta(seconds=1)
    answering.start(ASKED, _Recorded())
    assert answering.claim(token) is not None

    wall.at += timedelta(seconds=2)
    answering.start(ASKED, _Recorded())
    assert answering.claim(token) is None


async def test_time_to_first_character_is_counted_from_the_first_that_says_something():
    """Providers open a stream with empty frames. Counted from those, the
    time would say when the connection opened, not when the answer began."""
    clock = _Clock()
    tutor = _Scripted(Tick(1), "", Tick(2), "Hi", Tick(4), "!", clock=clock)
    answering, recorded = Tutoring(tutor, now=_Wall(), elapsed=clock), _Recorded()
    answering.start(ASKED, recorded)

    finished = await recorded.wait()
    assert (finished.first_ms, finished.total_ms) == (3000, 7000)


async def test_a_failed_answer_is_recorded_with_the_model_and_level_it_was_asked_for():
    """Resolved when asked, not read off the tutor afterwards: the tutor's own
    `model` is only the default. A failed turn is the one a comparison most
    wants to tell apart."""
    tutor = _Scripted("Partly", RuntimeError("overloaded"))
    answering, recorded = Tutoring(tutor, now=_Wall()), _Recorded()
    answering.start(ASKED, recorded, model="other-model")

    finished = await recorded.wait()
    assert (finished.text, finished.failure) == ("Partly", "overloaded")
    assert (finished.model, finished.thinking) == ("other-model", "low")


# -- an answer that uses tools ---------------------------------------------------------

DRAW = ToolCall(id="c1", name="draw", input={"shape": "circle"})


def _always_a_call(offered: Sequence[Any]) -> list[Any]:
    """Calls a tool whenever one is offered; answers in words when none is."""
    return [DRAW, Usage(10, 1, None, None)] if offered else ["In words.", Usage(10, 1, None, None)]


async def _with_tools(tutor: _Scripted, server: dict[str, Any]) -> Finished:
    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    answering, recorded = Tutoring(tutor, now=_Wall()), _Recorded()
    answering.start_with_tools(ASKED, recorded, None, None, ["draw"], server, pictures)
    return await recorded.wait()


async def test_the_last_round_offers_no_tools_so_the_answer_ends_in_words():
    """A bound on cost, and on a tutor stuck redrawing the same graph."""
    tutor = _Scripted(rounds=_always_a_call)
    finished = await _with_tools(tutor, {"draw": lambda _: {"ok": True}})

    assert len(tutor.conversed) == tutoring.MOST_TOOL_ROUNDS + 1
    assert [bool(offered) for _, offered in tutor.conversed][-2:] == [True, False]
    assert finished.text == "In words."


async def test_every_round_is_billed():
    tutor = _Scripted(rounds=_always_a_call)
    finished = await _with_tools(tutor, {"draw": lambda _: {"ok": True}})

    rounds = tutoring.MOST_TOOL_ROUNDS + 1
    assert finished.usage == Usage(10 * rounds, rounds, None, None)


async def test_the_model_s_turn_goes_back_as_the_provider_gave_it():
    """The provider's turn carries what it needs to go on from it (thinking
    and its signatures; see `providers.base.Tool`), so it is sent back whole."""
    turn = {"role": "assistant", "content": "", "tool_calls": ["..."], "anthropic_content": ["signed"]}
    tutor = _Scripted(rounds=lambda offered: [DRAW, turn] if offered else ["Done."])
    await _with_tools(tutor, {"draw": lambda _: {"ok": True, "text": "drawn"}})

    second, _ = tutor.conversed[1]
    assert second[-2] is turn
    assert second[-1] == {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "drawn"}],
    }


async def test_a_browser_that_never_answers_a_call_is_given_up_on(monkeypatch: pytest.MonkeyPatch):
    """The model is told to carry on without it, and the answer goes on."""
    monkeypatch.setattr(tutoring, "TOOL_WAIT_SECONDS", 0.01)
    tutor = _Scripted(rounds=lambda offered: [DRAW] if len(tutor.conversed) == 1 else ["Without it."])
    finished = await _with_tools(tutor, server={})  # `draw` is the browser's

    assert finished.failure is None
    assert finished.text == "Without it."
    [part] = [part for part in finished.parts or [] if part["type"] == "tool"]
    assert part["result"]["ok"] is False
    assert "did not answer" in part["result"]["text"]


async def test_a_server_tool_that_fails_is_told_to_the_model_and_the_answer_goes_on():
    """A read that raises -- a database hiccup, a bug -- is one failed call,
    not a failed answer."""

    async def broken(_: Any) -> dict[str, Any]:
        raise RuntimeError("the database went away")

    tutor = _Scripted(rounds=lambda offered: [DRAW] if len(tutor.conversed) == 1 else ["Without it."])
    finished = await _with_tools(tutor, {"draw": broken})

    assert (finished.failure, finished.text) == (None, "Without it.")
    second, _ = tutor.conversed[1]
    assert second[-1] == {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "That tool failed: the database went away. Carry on without it."}],
        "is_error": True,
    }
