"""What this package needs of a collaboration service, and nothing more.

A room is one entry's shared Yjs document, and is named for both (`name_room`):
it outlives every rename, every move and every close, because none of those
change what a room is about, and ends when the file gets another document,
whose characters must not meet those of the first (`documents.py`).

THE SERVICE CARRIES what people type from one browser to another, and may lose
any of it. The file's document is in the database (`documents.py`). Browsers get
it from this backend, and bring it to the room as they join it.

So two things are asked of a service: to let a browser in, and to say what a
room holds, for a write from outside that is about to be made in a line
somebody is typing (`main.read_rooms`). Who may be let in is the host's to
decide (`routes/collaboration.py`).
"""

from __future__ import annotations

from typing import Any, Protocol
from uuid import UUID


def name_room(entry: UUID, document: UUID) -> str:
    """The room of the file `entry` while its document is `document`."""
    return f"{entry}-{document}"


def read_entry(room: str) -> UUID:
    """The file whose room this is. Raises `ValueError` for what `name_room`
    doesn't make."""
    entry, dash, document = room[:36], room[36:37], room[37:]
    if dash != "-" or name_room(UUID(entry), UUID(document)) != room:
        raise ValueError("not a room's name")
    return UUID(entry)


class ICollaboration(Protocol):
    """The server-side half of a collaboration service."""

    async def token(self, room: str, *, user: str, writable: bool = True) -> dict[str, Any]:
        """What the service's browser client needs to join this one room, which
        is there from then on: some of the fields of
        `routes.collaboration.CollaborationToken`. With `writable=False` it
        can't change the room."""
        ...

    async def document(self, room: str) -> bytes:
        """This room's whole Yjs document, as an update. Nothing (`b""`, or an
        update with nothing in it) for a room nobody has written to or that
        doesn't exist. One that could not be read raises."""
        ...
