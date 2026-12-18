"""Rooms as pycrdt documents held in this process: the simplest service there is.

What the keeper tests run against, beside a stubbed Y-Sweet, and the reference
the others are held to. NOT what `COLLABORATION=none` uses: a process forgets
its rooms when it stops, and the keeper's own table of rooms does not (see
`local.py`, which keeps the same documents in the database).
"""

from __future__ import annotations

from typing import Any, final

from pycrdt import Doc

from .local import RoomNotFound


@final
class InMemory:
    """An `ICollaboration` whose rooms are pycrdt documents in this process.

    For tests only: nothing survives the object.
    """

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}
        """Each room's document, by room id. A test may type into one
        directly, as a member's editor would."""

    async def create(self, room: str) -> None:
        self.rooms.setdefault(room, Doc())

    async def document(self, room: str) -> bytes:
        doc = self.rooms.get(room)
        return b"" if doc is None else doc.get_update()

    async def send(self, room: str, update: bytes) -> None:
        """Raises `RoomNotFound` for a room nobody created, as a service would."""
        doc = self.rooms.get(room)
        if doc is None:
            raise RoomNotFound(f"room {room} was never created")
        doc.apply_update(update)
