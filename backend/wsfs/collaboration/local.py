"""Collaboration with no collaboration service: `COLLABORATION=none`.

The rooms are pycrdt documents in this process, and a browser reaches them
through this backend's own routes (`routes/collaboration.py`) instead of
through a service. Meant for development and for trying the app out; a
deployment uses a real service, and the backend refuses to start one with
`none` (see `read_collaboration_kind`).

A restart forgets them, as any service may: what was typed is in the browsers
it was typed in, and in their files once saved.

TOLD, NOT POLLED. A browser holds one `watch` open for all the rooms it has,
and every update wakes the watches on that room. So somebody else's typing
arrives as fast as it would over a socket. What a watch answers is a room's
VERSION, not its content: the browser reads the room then, and a version is
only "something changed since you last looked".

One process serves the app unless `WEB_CONCURRENCY` says otherwise; with
several, each has rooms of its own, and people hear each other through the
files' versions alone.
"""

from __future__ import annotations

import asyncio
import secrets
from collections.abc import Mapping
from typing import Any, final

from pycrdt import Doc

from ..updates import read_update


@final
class Local:
    """An `ICollaboration` with no service: rooms kept in this process.

    Besides what every service does, it answers what a browser would otherwise
    ask a service: `send` and `since` to sync, and `watch` to hear about
    changes. `routes/collaboration.py` serves them.
    """

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}
        """Each room's document, by room id."""
        self._epoch = secrets.token_hex(4)
        self._writes: dict[str, int] = {}
        self._registrations: set[tuple[frozenset[str], asyncio.Future[None]]] = set()

    async def token(self, room: str, *, user: str, writable: bool = True) -> dict[str, Any]:
        """Nothing: the browser asks this backend, as itself."""
        return {}

    def version(self, room: str) -> str:
        """An opaque token that changes with every write to the room, and with
        every restart. Only compare it for equality.

        See `test_a_restart_never_looks_like_no_change`."""
        return f"{self._epoch}.{self._writes.get(room, 0)}"

    async def watch(self, versions: Mapping[str, str | None], wait: float) -> dict[str, str]:
        """The rooms in `versions` whose version is no longer the one given, with
        their versions now: at once if any is, otherwise as soon as one of
        them is written, or nothing after `wait` seconds."""

        def find_changed() -> dict[str, str]:
            now = {room: self.version(room) for room in versions}
            return {room: version for room, version in now.items() if version != versions[room]}

        already = find_changed()
        if already or wait <= 0:
            return already
        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        registration = (frozenset(versions), waiter)
        self._registrations.add(registration)
        try:
            await asyncio.wait({waiter}, timeout=wait)
        finally:
            self._registrations.discard(registration)
        return find_changed()

    async def document(self, room: str) -> bytes:
        doc = self.rooms.get(room)
        return b"" if doc is None else doc.get_update()

    async def send(self, room: str, update: bytes) -> None:
        """Merge `update` into the room, then wake the watches on it. Raises
        `NotAnUpdate`."""
        read = read_update(update)
        self.rooms.setdefault(room, Doc()).apply_update(read.data)
        self._writes[room] = self._writes.get(room, 0) + 1
        for rooms, waiter in list(self._registrations):
            if room in rooms and not waiter.done():
                waiter.set_result(None)

    async def since(self, room: str, state: bytes) -> tuple[bytes, bytes]:
        """What the room holds that a client at `state` (a Yjs state vector)
        does not -- the update a browser applies to catch up, everything for
        an empty state -- and the room's own state vector, from which the
        browser works out what the room lacks in turn."""
        doc = self.rooms.get(room) or Doc()
        return doc.get_update(state or None), doc.get_state()
