"""Collaboration with no collaboration service: `COLLABORATION=none`.

The rooms are pycrdt documents this backend keeps itself, one row each in
`wsfs_local_rooms`, and a browser reaches them through this backend's own
routes (`routes/collaboration.py`) instead of through a service. Meant for
development and for trying the app out; a deployment uses a real service, and
the backend refuses to start one with `none` (see `chosen`).

IN THE DATABASE, NOT IN THE PROCESS. The keeper's own table of rooms
(`wsfs.models.Room`) remembers that a room was created and where its text
stands, on the understanding that a room once created is never lost. A room
held in memory would be lost by every restart while that row survived, and
the keeper would then trust an empty room or seed it a second time.

EACH CHANGE UNDER THE ROW'S LOCK: read, merge with pycrdt, write back, in one
transaction. Two requests (or two workers) sending at once both land.
"""

from __future__ import annotations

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
    def __init__(self, database: Database) -> None:
        self._database = database

    async def create(self, room: str) -> None:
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
            held = (
                await session.exec(
                    select(LocalRoom.document).where(col(LocalRoom.room) == room)
                )
            ).first()
        return held or b""

    async def send(self, room: str, update: bytes) -> None:
        async with self._database.session() as session:
            held = (
                await session.exec(
                    select(LocalRoom)
                    .where(col(LocalRoom.room) == room)
                    .with_for_update()
                )
            ).first()
            if held is None:
                raise RoomNotFound(f"room {room} was never created")
            doc = _doc(held.document)
            doc.apply_update(update)
            held.document = doc.get_update()
            session.add(held)
            await session.commit()

    async def since(self, room: str, state: bytes) -> tuple[bytes, bytes]:
        """What the room holds that a client at `state` (a Yjs state vector)
        does not -- the update a browser applies to catch up, everything for
        an empty state -- and the room's own state vector, from which the
        browser works out what the room lacks in turn."""
        doc = _doc(await self.document(room))
        return doc.get_update(state or None), doc.get_state()
