"""Collaboration with no collaboration service: `COLLABORATION=none`.

The rooms are pycrdt documents this backend keeps itself, one row each in
`wsfs_local_rooms`, and a browser reaches them through this backend's own
routes (`routes/collaboration.py`) instead of through a service. Meant for
development and for trying the app out; a deployment uses a real service, and
the backend refuses to start one with `none` (see `read_collaboration_kind`).

IN THE DATABASE, NOT IN THE PROCESS. The keeper's own table of rooms
(`wsfs.models.Room`) remembers that a room was created and where its text
stands, on the understanding that a room once created is never lost. A room
held in memory would be lost by every restart while that row survived, and
the keeper would then trust an empty room or seed it a second time.

EACH CHANGE UNDER THE ROW'S LOCK: read, merge with pycrdt, write back, in one
transaction. Two requests (or two workers) sending at once both land.

TOLD, NOT POLLED. A browser holds one `watch` open for all the rooms it has,
and every write here -- a browser's, or the keeper's own (the tutor's edits, a
restored version) -- wakes the watches on that room once it is committed. So
somebody else's typing arrives as fast as it would over a socket, and a tab
that saves half a second after its own last keystroke has heard the other
person's by then. What a watch answers is a room's VERSION, not its content:
the browser reads the room as before, and a version is only "something changed
since you last looked".

IN THE PROCESS, deliberately, unlike the rooms themselves: a version that a
restart forgets costs one extra read, because every version carries this
process's epoch and a browser's last one then no longer matches. One process
serves the app unless `WEB_CONCURRENCY` says otherwise; with several, a write
in another process wakes nobody here, and the browser's slow poll is what
brings it.
"""

from __future__ import annotations

import asyncio
import secrets
from collections.abc import Mapping
from typing import Any, final

from pycrdt import Doc
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select

from database.root import Database

from ..models import LocalRoom


class RoomNotFound(RuntimeError):
    """A write to a room nobody created, as a service would refuse it."""


def _doc(document: bytes) -> Doc[Any]:
    doc: Doc[Any] = Doc()
    if document:
        doc.apply_update(document)
    return doc


@final
class Local:
    """An `ICollaboration` with no service: rooms kept in this backend's
    database (`COLLABORATION=none`).

    Besides the three operations every service has, it answers what a browser
    would otherwise ask a service: `since` to sync, and `version` and `watch`
    to hear about changes. `routes/collaboration.py` serves them.
    """

    def __init__(self, database: Database) -> None:
        self._database = database
        self._epoch = secrets.token_hex(4)
        self._writes: dict[str, int] = {}
        """Writes per room since this process started: one int for each room
        written, which is what `none` (development) can afford."""
        self._registrations: set[tuple[frozenset[str], asyncio.Future[None]]] = set()

    def version(self, room: str) -> str:
        """An opaque token that changes with every write to the room, and with
        every restart. Only compare it for equality.

        See `test_a_restart_never_looks_like_no_change`."""
        return f"{self._epoch}.{self._writes.get(room, 0)}"

    def _count_write(self, room: str) -> None:
        self._writes[room] = self._writes.get(room, 0) + 1
        for rooms, waiter in list(self._registrations):
            if room in rooms and not waiter.done():
                waiter.set_result(None)

    async def watch(self, versions: Mapping[str, str | None], wait: float) -> dict[str, str]:
        """The rooms in `versions` whose version is no longer the one given, with
        their versions now: at once if any is, otherwise as soon as one of
        them is written, or nothing after `wait` seconds.

        Holds no session while it waits; the writes it waits for open their
        own."""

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

    async def create(self, room: str) -> None:
        """Insert the room's row, empty, unless it already has one."""
        async with self._database.session() as session:
            await session.execute(
                insert(LocalRoom)
                .values(room=room, document=b"")
                .on_conflict_do_nothing(index_elements=["room"])
            )
            await session.commit()

    async def document(self, room: str) -> bytes:
        """A room nobody has written to (or nobody created) reads as nothing."""
        async with self._database.session() as session:
            document_bytes = (
                await session.exec(
                    select(LocalRoom.document).where(col(LocalRoom.room) == room)
                )
            ).first()
        return document_bytes or b""

    async def send(self, room: str, update: bytes) -> None:
        """Merge `update` into the room under its row lock, then wake the
        watches on it.

        Raises `RoomNotFound` for a room nobody created. Updates sent at the
        same time all land (`test_updates_sent_at_once_all_land`).
        """
        async with self._database.session() as session:
            row = (
                await session.exec(
                    select(LocalRoom)
                    .where(col(LocalRoom.room) == room)
                    .with_for_update()
                )
            ).first()
            if row is None:
                raise RoomNotFound(f"room {room} was never created")
            doc = _doc(row.document)
            doc.apply_update(update)
            row.document = doc.get_update()
            session.add(row)
            await session.commit()
        # Once committed, so a watch it wakes reads what it was woken for.
        self._count_write(room)

    async def since(self, room: str, state: bytes) -> tuple[bytes, bytes]:
        """What the room holds that a client at `state` (a Yjs state vector)
        does not -- the update a browser applies to catch up, everything for
        an empty state -- and the room's own state vector, from which the
        browser works out what the room lacks in turn."""
        doc = _doc(await self.document(room))
        return doc.get_update(state or None), doc.get_state()
