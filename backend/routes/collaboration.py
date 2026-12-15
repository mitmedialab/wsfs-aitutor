"""What a browser needs to join a file's room, whichever service carries it.

`GET /collaboration/token` answers which service this deployment uses
(`COLLABORATION`), and with `?room=` also what that service's browser client
needs for that one room: a Liveblocks token, a Y-Sweet client token, or
nothing at all under `none`. The browser picks its provider from the answer.

UNDER `none` the rooms are this backend's own (`wsfs.collaboration.Local`),
and the routes under `/collaboration/rooms` are the whole of the browser's
connection to them: read what it lacks, send what it typed, and watch -- one
request held open for all of a tab's rooms, answered as soon as one of them
changes. Updates travel as base64 in JSON, like everything else the generated
client sends.

A ROOM IS AN ENTRY, and only somebody subscribed to that entry's workspace may
have a token for it or read it -- the same gate as every other workspace route.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Collection
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Path, status
from pydantic import BaseModel, Field
from sqlmodel import col, select

from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from routes.dependencies import UserIDDependency
from wsfs.backend import get_backend
from wsfs.collaboration import Kind, Liveblocks, Local, YSweet, chosen, generation
from wsfs.models import Entry

router = APIRouter(prefix="/collaboration")


class CollaborationToken(BaseModel):
    """Which service carries rooms here, and what its browser client needs."""

    provider: Kind
    """The service this deployment uses (`COLLABORATION`)."""
    token: str | None = None
    """Liveblocks: the token for this person in this room."""
    client_token: dict[str, Any] | None = None
    """Y-Sweet: the client token `@y-sweet/client` connects with."""
    generation: str | None = None
    """Without a room: which generation of rooms this deployment's are. A
    browser keeps its own copies of rooms from this generation only (see
    `wsfs.collaboration.generation`)."""


class RoomUpdate(BaseModel):
    update: str
    """A Yjs update, base64."""


class RoomRead(RoomUpdate):
    state: str
    """The room's own state vector, base64: what it already holds, so the
    browser can send only what it lacks."""


async def may_enter(user_id: UUID, room: str) -> None:
    """Refuse unless the room is an entry in a workspace this user is in."""
    await may_enter_all(user_id, [room])


async def may_enter_all(user_id: UUID, rooms: Collection[str]) -> None:
    """`may_enter`, for several rooms in one query: refuse unless every one
    of them is an entry in a workspace this user is in."""
    try:
        entries = {UUID(room) for room in rooms}
    except ValueError:
        entries = None
    allowed: set[UUID] = set()
    if entries:
        async with db.session() as session:
            allowed = set(
                (
                    await session.exec(
                        select(Entry.id)
                        .join(
                            WorkspaceSubscription,
                            col(WorkspaceSubscription.workspace_id) == col(Entry.workspace_id),
                        )
                        .where(col(Entry.id).in_(entries))
                        .where(col(WorkspaceSubscription.user_id) == user_id)
                    )
                ).all()
            )
    if not entries or allowed != entries:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this room, or it does not exist.",
        )


@router.get("/token", operation_id="collaboration.token")
async def collaboration_token(
    user_id: UserIDDependency, room: str | None = None
) -> CollaborationToken:
    """Which service this deployment uses and, with `room` (an entry's id),
    what the browser needs to join that room. 403 unless the room is an
    entry in a workspace the caller is in."""
    kind = chosen()
    if room is None:
        async with db.session() as session:
            return CollaborationToken(provider=kind, generation=await generation.current(session))
    await may_enter(user_id, room)
    service = get_backend().keeper.collaboration
    if isinstance(service, Liveblocks):
        return CollaborationToken(provider=kind, token=await service.token(str(user_id), room))
    if isinstance(service, YSweet):
        return CollaborationToken(provider=kind, client_token=await service.token(room))
    return CollaborationToken(provider=kind)


def _local() -> Local:
    """This backend's own rooms, or a 404 when another service keeps them."""
    service = get_backend().keeper.collaboration
    if not isinstance(service, Local):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Rooms are kept by the collaboration service, not here.",
        )
    return service


def _encoded(data: bytes) -> str:
    return base64.b64encode(data).decode()


def _decoded(text: str) -> bytes:
    """Base64 from a client, or a 422."""
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail="not base64")


@router.get("/rooms/{room}", operation_id="collaboration.room.read")
async def room_read(
    room: Annotated[str, Path()], user_id: UserIDDependency, since: str = ""
) -> RoomRead:
    """What the room holds that a client at state vector `since` lacks, and
    where the room itself stands."""
    local = _local()
    await may_enter(user_id, room)
    update, state = await local.since(room, _decoded(since) if since else b"")
    return RoomRead(update=_encoded(update), state=_encoded(state))


class RoomSent(RoomUpdate):
    room: str
    """The room: an entry's id."""


@router.post("/rooms", operation_id="collaboration.room.send")
async def room_send(body: RoomSent, user_id: UserIDDependency) -> None:
    """Merge a client's update into its room, as the keeper hands one over.

    The room is in the body, not the path, so the generated client sends this
    like every other body (`request(..., "body", ...)`)."""
    _local()
    await may_enter(user_id, body.room)
    await get_backend().keeper.hand_over(body.room, _decoded(body.update))


WATCH_SECONDS = 25.0
"""How long a watch waits for a change before answering that there was none.

Under the half minute at which proxies start closing idle requests, and long
enough that an idle tab asks about twice a minute."""

WATCHED_AT_MOST = 256
"""Rooms one watch may name: far more files than a tab opens at once."""


class RoomsWatched(BaseModel):
    rooms: dict[str, str | None] = Field(min_length=1, max_length=WATCHED_AT_MOST)
    """Each room this tab has open, and the version of it the tab last heard
    of: null for none yet."""


class RoomsChanged(BaseModel):
    rooms: dict[str, str]
    """The rooms whose version is no longer the one given, with their versions
    now. Empty when none changed within `WATCH_SECONDS`."""


@router.post("/rooms/watch", operation_id="collaboration.rooms.watch")
async def rooms_watch(body: RoomsWatched, user_id: UserIDDependency) -> RoomsChanged:
    """Answer as soon as any of these rooms has changed since the version
    given, rather than every time a tab asks.

    ONE PER TAB, for all its rooms: a browser keeps about six connections to
    a host, the workspace's event stream holds one, and a watch per open file
    would take the rest. Held open like a stream, so the admission gate waves
    it through (`utils.admission.LONG_LIVED`): it holds no connection to the
    database while it waits."""
    local = _local()
    await may_enter_all(user_id, body.rooms.keys())
    return RoomsChanged(rooms=await local.watch(body.rooms, WATCH_SECONDS))
