"""Per-workspace controller (the actor pattern).

One controller per workspace per process. All writes -- transactional requests
AND Initialize -- flow through submit(), which serializes them and fans
committed events out to subscribed streams, and then tells the watcher
(`watch.py`), which checks the files the app acts on. Reads (Content, blobs) bypass it
entirely; MVCC handles them. What the watcher concludes reaches the same
streams as a `Notice` (`ControllerRegistry.tell`).

Initialize's one-consistent-view guarantee comes from that exclusion, not from
an isolation level.

TOPOLOGY: "one controller per workspace" is only true within a process, and
stream positions are counted in that process's memory -- so exactly one
process may serve a workspace's writes, and nothing here enforces it. That is
deliberately the operator's promise (ARCHITECTURE.md invariant 11): the
database holds no lock, no lease and no connection on a workspace's behalf,
which is what makes a live workspace cost nothing to keep.

What keeps a second writer from changing the MEANING of a stream, rather than
merely making it ugly, is that events are grouped by the transaction that
caused them rather than by the position they landed at.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, Awaitable
from contextlib import asynccontextmanager
from dataclasses import dataclass
import logging
from typing import Any, Callable, TypeVar, final
from uuid import UUID

from .stream import CommittedEvent, Positions, Stream
from database.root import Database

T = TypeVar("T")

_log = logging.getLogger(__name__)

CommitListener = Callable[[UUID, list[CommittedEvent]], None]
"""Told of each write's events once it has committed, inside the workspace's
write lock: it must not block (`watch.Watcher.note_commit` only notes it)."""

@final
@dataclass(frozen=True)
class Notice:
    """Something a stream says that is not a change to a file: where a watched
    file stands, say (`watch.WATCHED_STATE`). Sent as an event of its own name.

    It has NO POSITION, so a stream sends it as it comes and a replay never
    has it: whoever tells one also tells a stream, as it opens, what stands
    then (`main.follow`'s `read_notices`)."""

    event: str
    """The event's name, which the client reads it by."""
    payload: dict[str, Any]


StreamItem = CommittedEvent | Notice
"""What a stream's queue holds."""

SubmitFn = Callable[[], Awaitable[tuple[T, list[CommittedEvent]]]]
"""One unit of work for `WorkspaceController.submit`. It opens its own
session, commits inside, and returns its result and the events that commit
produced."""


@final
class WorkspaceController:
    """One workspace's writer: runs its writes one at a time, and hands each
    one's events to every stream open on it. Got from `ControllerRegistry`."""

    def __init__(
        self, workspace_id: UUID, positions: Positions, commit_listener: CommitListener | None = None
    ) -> None:
        self.workspace_id = workspace_id
        self.positions = positions
        self._commit_listener = commit_listener
        """The workspace's position counter, which `service.approve` takes from."""
        self._serial = asyncio.Lock()  # the queue: one write at a time
        self.streams: set[asyncio.Queue[StreamItem]] = set()
        """The queue of each open stream on this workspace."""

    async def submit(self, fn: SubmitFn[T]) -> T:
        """Run `fn` once every write before it has finished, then give its
        events to every stream, in commit order, before the next write
        starts. Answers what `fn` answers; raises what it raises, and then
        gives no events."""
        async with self._serial:
            result, events = await fn()
            # Fan out inside the lock, so stream queues observe events in
            # commit order by construction rather than by protocol.
            for event in events:
                for queue in list(self.streams):
                    queue.put_nowait(event)
            if events and self._commit_listener is not None:
                try:
                    self._commit_listener(self.workspace_id, events)
                except Exception:  # the write stands whatever a listener does
                    _log.exception("telling of a commit to %s", self.workspace_id)
            return result


@final
class ControllerRegistry:
    """Owns controller lifecycle. One lock guards get-or-create AND release,
    with release re-checking the count inside the lock -- closing the race
    where a count hits zero, teardown starts, and a new stream grabs a dying
    controller.

    Release is grace-delayed: the client sync loop turns every network blip
    into a disconnect/reconnect pair, and count-to-zero-destroy would rebuild
    the controller (and re-read its position) on each one.
    """

    def __init__(
        self,
        database: Database,
        stream: Stream,
        *,
        grace_seconds: float = 30.0,
        commit_listener: CommitListener | None = None,
    ) -> None:
        self._database = database
        self._stream = stream
        self.grace_seconds = grace_seconds
        self.commit_listener = commit_listener
        """Told of every controller's commits (`watch.Watcher.note_commit`)."""
        self._controllers: dict[UUID, WorkspaceController] = {}
        self._counts: dict[UUID, int] = {}
        self._pending: dict[UUID, asyncio.Task[None]] = {}
        self._seeding_locks: dict[UUID, asyncio.Lock] = {}
        self._floors: dict[UUID, int] = {}
        self._lock = asyncio.Lock()

    # -- access -----------------------------------------------------------

    @asynccontextmanager
    async def visit(self, workspace_id: UUID) -> AsyncGenerator[WorkspaceController]:
        """Access for one mutation or Initialize, held for its duration.

        Held, not transient, because the controller carries the workspace's
        position counter: retiring it while a submission is in flight would
        let its successor re-seed from rows that have not committed yet, and
        hand out a position that is about to be taken.
        """
        controller = await self._enter(workspace_id)
        try:
            yield controller
        finally:
            await self._leave(workspace_id)

    async def acquire_stream(
        self, workspace_id: UUID, queue: asyncio.Queue[StreamItem]
    ) -> WorkspaceController:
        """Open a stream on this workspace: `queue` gets every event committed
        from now on. Pair with `release_stream`."""
        controller = await self._enter(workspace_id)
        async with self._lock:
            controller.streams.add(queue)
        return controller

    async def release_stream(
        self, workspace_id: UUID, queue: asyncio.Queue[StreamItem]
    ) -> None:
        """Close a stream `acquire_stream` opened. The controller retires
        `grace_seconds` after nothing holds it."""
        async with self._lock:
            controller = self._controllers.get(workspace_id)
            if controller is not None:
                controller.streams.discard(queue)
        await self._leave(workspace_id)

    def tell(self, workspace_id: UUID, notice: Notice) -> None:
        """Put `notice` on every stream open on this workspace now. A stream
        holds its controller, so a workspace with none open has nobody to
        tell. Never blocks: the queues are unbounded."""
        controller = self._controllers.get(workspace_id)
        if controller is None:
            return
        for queue in list(controller.streams):
            queue.put_nowait(notice)

    async def _enter(self, workspace_id: UUID) -> WorkspaceController:
        async with self._lock:
            existing = self._controllers.get(workspace_id)
            if existing is not None:
                return self._claim(workspace_id, existing)
            seeding_lock = self._seeding_locks.setdefault(workspace_id, asyncio.Lock())
        # Seeding reads the database, and the registry-wide lock is not held
        # across it: one workspace waking up must not stall every other
        # workspace's first request behind its round trip. The per-workspace
        # lock is what keeps two arrivals from seeding one workspace twice.
        async with seeding_lock:
            async with self._lock:
                existing = self._controllers.get(workspace_id)
                if existing is not None:
                    return self._claim(workspace_id, existing)
            high_water = await self._read_high_water(workspace_id)
            async with self._lock:
                controller = self._controllers.get(workspace_id)
                if controller is None:
                    controller = self._start_controller(workspace_id, high_water)
                return self._claim(workspace_id, controller)

    def _claim(
        self, workspace_id: UUID, controller: WorkspaceController
    ) -> WorkspaceController:
        """Claim the controller, under `self._lock`. Nothing awaits in here,
        which is what makes "found it" and "counted it" one step -- a retire
        cannot slip between them."""
        self._counts[workspace_id] = self._counts.get(workspace_id, 0) + 1
        returned_within_grace = self._pending.pop(workspace_id, None)
        if returned_within_grace:
            _ = returned_within_grace.cancel()
        return controller

    async def _leave(self, workspace_id: UUID) -> None:
        async with self._lock:
            self._counts[workspace_id] = max(0, self._counts.get(workspace_id, 0) - 1)
            self._schedule_release_if_idle(workspace_id)

    # -- lifecycle ----------------------------------------------------------

    async def _read_high_water(self, workspace_id: UUID) -> int:
        async with self._database.session() as session:
            return await self._stream.high_water(session, workspace_id)

    def _start_controller(self, workspace_id: UUID, high_water: int) -> WorkspaceController:
        """A controller starting above everything this workspace has used.

        The logs are the truth, and a fresh process has nothing else to read.
        But they can UNDERSTATE it: a submission that rolled back consumed a
        position no committed row carries, and a successor reading only the
        logs would hand that number out a second time. So this process also
        remembers the last position each of its own controllers issued, past
        the controller itself, and takes it as a floor. One integer per
        workspace it has ever served -- the cheapest thing in the registry.

        Read under the lock, at the moment of installation rather than at the
        moment the database was read, so a controller that lived and retired
        while this one was being seeded still raises the floor.
        """
        controller = WorkspaceController(
            workspace_id,
            Positions(max(high_water, self._floors.get(workspace_id, 0))),
            self.commit_listener,
        )
        self._controllers[workspace_id] = controller
        return controller

    def _schedule_release_if_idle(self, workspace_id: UUID) -> None:
        idle = self._counts.get(workspace_id, 0) == 0
        if idle and workspace_id not in self._pending:
            self._pending[workspace_id] = asyncio.get_running_loop().create_task(
                self._release_later(workspace_id)
            )

    async def _release_later(self, workspace_id: UUID) -> None:
        try:
            await asyncio.sleep(self.grace_seconds)
        except asyncio.CancelledError:
            return
        async with self._lock:
            _ = self._pending.pop(workspace_id, None)
            if self._counts.get(workspace_id, 0) == 0:  # re-check INSIDE the lock
                self._retire(workspace_id)

    def _retire(self, workspace_id: UUID) -> None:
        """The controller goes; the last position it issued stays.

        Everything else is rebuilt from the logs by whoever takes the
        workspace on next, which is what makes a kill -9 and a clean shutdown
        the same event for a workspace. Why the position survives is in
        `_start_controller`.
        """
        _ = self._counts.pop(workspace_id, None)
        _ = self._seeding_locks.pop(workspace_id, None)
        retired_controller = self._controllers.pop(workspace_id, None)
        if retired_controller is not None:
            self._floors[workspace_id] = max(
                retired_controller.positions.at, self._floors.get(workspace_id, 0)
            )

    async def shutdown(self) -> None:
        """Retire every controller now, without waiting out the grace."""
        async with self._lock:
            for pending in self._pending.values():
                _ = pending.cancel()
            self._pending.clear()
            for workspace_id in list(self._controllers):
                self._retire(workspace_id)

    # -- introspection (tests, ops) ------------------------------------------

    def live(self, workspace_id: UUID) -> WorkspaceController | None:
        """The workspace's controller, if one is alive."""
        return self._controllers.get(workspace_id)

    def count(self, workspace_id: UUID) -> int:
        """How many submissions and streams hold the workspace's controller."""
        return self._counts.get(workspace_id, 0)
