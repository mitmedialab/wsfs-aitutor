"""Rooms filled ahead of anybody opening them, when nobody is waiting.

A room that nobody filled is filled by the first person to open its file, who
waits for it. Filling it ahead saves them that. But a class opens an activity
within a minute, every student is given every starter file, and a room costs
three calls to the collaboration server and five to the database: filled as
soon as they could be, the rooms of the first students were filled in the time
of the students still waiting for their files.

So they queue here, for the whole process. A few are filled at a time, and
only while the app has next to nothing to answer. Everybody's first file goes
before anybody's second. One that has waited `PATIENCE_SECONDS` is filled
however busy it is: a room nobody fills is a wait put off, not one saved.

NOTHING WAITS FOR THIS QUEUE. Opening a file makes its room hold the file's
text there and then (`Keeper.check`), warmed or not, and a room reached here
after that is found done.
"""

from __future__ import annotations

import asyncio
import heapq
import logging
import time
from collections.abc import Callable, Sequence
from itertools import count
from typing import final
from uuid import UUID

from .keeper import Keeper

_log = logging.getLogger(__name__)

AT_ONCE = 4
"""How many of these rooms are filled at a time. Two seconds each with a hosted
collaboration server, so one at a time would take a class's rooms an hour."""

PATIENCE_SECONDS = 60.0
"""How long a room waits for a quiet moment before it is filled without one."""

LOOK_SECONDS = 0.1
"""How long between two looks at whether the app is busy. The first comes after
one of these too, so the answer that asked for the rooms is on its way first."""


@final
class WarmingQueue:
    """The rooms still to be filled, and the few tasks that fill them, which
    end when there are none."""

    def __init__(self, gate: asyncio.Semaphore, is_busy: Callable[[], bool]) -> None:
        self._gate = gate
        self._is_busy = is_busy
        self._waiting: list[tuple[int, int, float, Keeper, UUID]] = []
        self._order = count()
        self._workers: set[asyncio.Task[None]] = set()

    def __len__(self) -> int:
        return len(self._waiting)

    def add(self, keeper: Keeper, entries: Sequence[UUID]) -> None:
        """Fill these files' rooms, in this order, among everybody else's."""
        overdue = time.monotonic() + PATIENCE_SECONDS
        for rank, entry in enumerate(entries):
            heapq.heappush(self._waiting, (rank, next(self._order), overdue, keeper, entry))
        for _ in range(min(AT_ONCE, len(self._waiting)) - len(self._workers)):
            self._workers.add(asyncio.create_task(self._work()))

    def stop(self) -> None:
        """Fill no more. What is left is filled when it is opened."""
        self._waiting.clear()
        for worker in self._workers:
            _ = worker.cancel()

    async def _work(self) -> None:
        try:
            while self._waiting:
                await self._wait_for_a_quiet_moment()
                if self._waiting:
                    _, _, _, keeper, entry = heapq.heappop(self._waiting)
                    await self._fill(keeper, entry)
        finally:
            # Here and not in a callback: `add` counts the workers, and one
            # that has seen an empty queue must not be counted.
            self._workers.discard(asyncio.current_task())  # type: ignore[arg-type]

    async def _wait_for_a_quiet_moment(self) -> None:
        await asyncio.sleep(LOOK_SECONDS)
        while self._waiting and self._is_busy() and time.monotonic() < self._waiting[0][2]:
            await asyncio.sleep(LOOK_SECONDS)

    async def _fill(self, keeper: Keeper, entry: UUID) -> None:
        try:
            async with self._gate:
                _ = await keeper.ensure(str(entry))
        except Exception:  # its first open fills it instead
            _log.info("could not fill the room of %s ahead of its opening", entry, exc_info=True)
