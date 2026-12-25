"""One answer as it is being given (`Generation`): what it has said so far, who
is listening, and how it ended."""

from __future__ import annotations

import asyncio
import itertools
import logging
import secrets
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, AsyncIterator, Iterable, Sequence, cast

from . import kept
from .contract import CutShort
from .models import ChatAnswer
from .tutor import ThinkingEffort, Usage

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class AnswerRecord:
    """One completed generation, as the thing that records it needs it.

    ONE OBJECT RATHER THAN SIX ARGUMENTS. What is written down about an answer
    has grown twice now -- the model, then the level, then what it cost -- and
    each time it grew through a callback signature that every host implements.
    A record of what happened is a thing; passing it as one means the next
    measurement is a field here rather than a break for everybody.
    """

    text: str
    """What was produced, including a partial when something went wrong."""

    failure: str | None
    """Why it went wrong, when it did. Null when it finished or was cut short."""

    model: str
    """Which model said it -- resolved, never the caller's `None`."""

    thinking_level: ThinkingEffort | None
    """How hard it was asked to think, or null if that model has no say."""

    first_ms: int | None
    """Milliseconds until the first character. Null if there never was one."""

    total_ms: int
    """Milliseconds until the answer ended, however it ended."""

    usage: Usage | None
    """What it cost in tokens, if the provider said."""

    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools; null when it was only text.
    See `ChatAnswer.parts`."""

    cut_short: CutShort | None = None
    """How it ended, when it neither finished nor failed."""


@dataclass(frozen=True)
class SoFar:
    """What an answer still being given has come to: what is new in it since
    it was last kept, and what the whole of it has taken and cost."""

    pieces: list[str | dict[str, Any]]
    first_ms: int | None
    total_ms: int
    usage: Usage | None


@dataclass
class Generation:
    """One answer as it is produced, and everything a listener needs.

    ACCUMULATED RATHER THAN QUEUED. A queue is consumed, so an answer that
    finished before anybody attached would be delivered to nobody -- and
    attaching late is the ordinary case, since the request that starts this
    returns before the client has opened anything. Keeping the deltas means a
    listener replays from the beginning however late it is, and a second
    listener is free (`test_a_listener_who_attaches_after_the_end_still_hears_all_of_it`).
    """

    pieces: list[str | dict[str, Any]] = field(default_factory=list)
    """Text deltas, and -- for an answer using tools -- tool events between
    them (dicts: `{type: "tool" | "tool_result", ...}`). A `tool` event has
    two inputs: `input`, for the browser to carry out, and `asked`, the
    model's own, which is what is kept (`Preparer`)."""
    token: str = field(default_factory=lambda: secrets.token_hex(nbytes=16))
    """What names it to whoever listens (`Generations.claim`)."""
    done: bool = False
    """The answer has ended, however it ended."""
    failure: str | None = None
    """Why it went wrong, or None."""
    cut_short: CutShort | None = None
    """How it ended, when it neither finished nor failed."""
    progress: asyncio.Condition = field(default_factory=asyncio.Condition)
    """Notified whenever `pieces` grows or the answer ends."""
    ended: asyncio.Event = field(default_factory=asyncio.Event)
    """Set once `done`."""
    finished_at: datetime | None = None
    """When it ended, on the wall clock. Read by `Generations._forget_the_stale`."""

    async def add(self, delta: str) -> None:
        """Say some more text, and wake every listener."""
        async with self.progress:
            self.pieces.append(delta)
            self.progress.notify_all()

    pending_calls: dict[str, asyncio.Future[dict[str, Any]]] = field(default_factory=dict)
    """Tool calls the browser has been asked to carry out, by call id."""

    async def add_event(self, event: dict[str, Any]) -> None:
        """Say a tool event (`{type: "tool" | "tool_result", ...}`), and wake
        every listener."""
        async with self.progress:
            self.pieces.append(event)
            self.progress.notify_all()

    def expect(self, call: str) -> asyncio.Future[dict[str, Any]]:
        """Wait for the browser's result for `call`; `deliver_result` sets it."""
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self.pending_calls[call] = future
        return future

    def deliver_result(self, call: str, result: dict[str, Any]) -> bool:
        """The browser's result for a call. False if nothing is waiting."""
        future = self.pending_calls.pop(call, None)
        if future is None or future.done():
            return False
        future.set_result(result)
        return True

    _task: asyncio.Task[Any] | None = None
    """What is producing it, once it has begun and until it is ending."""
    _is_stopping: bool = False

    def begin(self) -> None:
        """Called by the task that produces it, first. Raises, as `stop` has
        its task raise, when it was stopped before it had begun."""
        if self._is_stopping:
            raise asyncio.CancelledError
        self._task = asyncio.current_task()

    def stop(self) -> None:
        """Have it end where it is: whoever is producing it is canceled,
        whatever they are waiting for, and its provider's stream closed. Does
        nothing once it is ending."""
        if self._is_stopping:
            return
        self._is_stopping = True
        if self._task is not None:
            self._task.cancel()

    def interrupt(self) -> None:
        """Have it end where it is because the server is going away. Does
        nothing once it is ending: it is being written down."""
        if self._task is not None:
            self._task.cancel()

    def was_canceled(self) -> CutShort:
        """What the cancellation that has just reached its task means. Stopping
        is over with it: the task goes on, to end the answer and keep it."""
        task, self._task = self._task, None
        if not self._is_stopping:
            return "interrupted"
        if task is not None:
            task.uncancel()
        return "stopped"

    async def end(self, failure: str | None, when: datetime, cut_short: CutShort | None = None) -> None:
        """The answer is over: every listener's `follow` finishes."""
        self._task = None
        if failure is not None:
            log_failed_answer(failure)
        async with self.progress:
            self.failure = failure
            self.cut_short = cut_short
            self.done = True
            self.finished_at = when
            self.ended.set()
            self.progress.notify_all()

    async def follow(self) -> AsyncIterator[str | dict[str, Any]]:
        """Every delta from the first, then every one as it arrives."""
        async for delta in self.follow_with_pauses(None, None):
            if delta is not None:
                yield delta

    async def follow_with_pauses(
        self, first: float | None, seconds: float | None
    ) -> AsyncIterator[str | dict[str, Any] | None]:
        """`follow`, and None once `first` seconds after the last delta, then
        each time `seconds` go by with nothing new."""
        at = 0
        pause = first
        while True:
            try:
                async with self.progress, asyncio.timeout(pause):
                    await self.progress.wait_for(lambda: len(self.pieces) > at or self.done)
            except TimeoutError:
                yield None
                pause = seconds
                continue
            pause = first
            async with self.progress:
                deltas = self.pieces[at:]
                at = len(self.pieces)
                is_over = self.done
            for delta in deltas:
                yield delta
            if is_over:
                return

    async def refuse_unanswered(self, why: str) -> None:
        """Answer the call it was waiting on as not done, for whoever is
        listening and for what is kept: a call is followed by its result."""
        waiting: dict[str, None] = {}
        for piece in self.pieces:
            if isinstance(piece, dict):
                if piece["type"] == "tool":
                    waiting[piece["id"]] = None
                else:
                    waiting.pop(piece["id"], None)
        for call in waiting:
            await self.add_event({"type": "tool_result", "id": call, "ok": False, "text": why, "images": [], "data": None})

    @property
    def text(self) -> str:
        """Everything said so far, without the tool events."""
        return "".join(piece for piece in self.pieces if isinstance(piece, str))


def parts_of(pieces: Sequence[str | dict[str, Any]]) -> list[dict[str, Any]] | None:
    """An answer's pieces as they are kept (`ChatAnswer.parts`): each stretch
    of words whole, and each call with its result. None for one of words alone."""
    parts: list[dict[str, Any]] = []
    calls: dict[str, dict[str, Any]] = {}
    for is_words, run in itertools.groupby((piece for piece in pieces if piece), lambda piece: isinstance(piece, str)):
        if is_words:
            parts.append({"type": "text", "text": "".join(cast(Iterable[str], run))})
            continue
        for event in cast(Iterable[dict[str, Any]], run):
            if event["type"] == "tool":
                calls[event["id"]] = {key: event[key] for key in ("type", "id", "name", "round")} | {"input": event["asked"]}
                parts.append(calls[event["id"]])
            else:
                calls[event["id"]]["result"] = {key: event[key] for key in ("ok", "text", "images", "data")}
    return parts if calls else None


def pieces_of(answer: ChatAnswer) -> list[str | dict[str, Any]]:
    """The other way from `parts_of`: a kept answer as it is heard again. The
    browser is asked for nothing: what it did is there."""
    parts = kept.unkeep(answer.parts, answer.text)
    if parts is None:
        return [answer.text]
    pieces: list[str | dict[str, Any]] = []
    for part in parts:
        if part["type"] == "text":
            pieces.append(part["text"])
            continue
        pieces.append({"type": "tool", "id": part["id"], "name": part["name"], "input": part["input"], "client": False})
        pieces.append({**part["result"], "type": "tool_result", "id": part["id"]})
    return pieces


def log_failed_answer(failure: str) -> None:
    """Say in the log why the tutor stopped: the provider's own words, cut
    short, and never the question. An expired key or an empty account fails
    every student's question, and is seen nowhere else. An answer a deploy
    interrupts has not failed (`cut_short`)."""
    logger.error("The tutor stopped before finishing: %s", " ".join(failure.split())[:300])
