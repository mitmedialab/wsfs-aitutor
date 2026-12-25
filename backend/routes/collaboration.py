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

A ROOM IS AN ENTRY, and only somebody who may open that entry's workspace
(`filesystems.access`) may have a token for it or read it -- the same gate as
every other workspace route.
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

from database.root import db
from routes import filesystems
from routes.dependencies import READ_ONLY, UserIDDependency
from wsfs.backend import get_backend
from wsfs.collaboration import Kind, Liveblocks, Local, YSweet, read_collaboration_kind, generation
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


class RoomDifference(RoomUpdate):
    state: str
    """The room's own state vector, base64: what it already holds, so the
    browser can send only what it lacks."""


async def may_enter(user_id: UUID, room: str, *, to_write: bool = False) -> bool:
    """Refuse unless the room is an entry in a workspace this user may read
    (or, `to_write`, change); answer whether they may change it."""
    return await may_enter_all(user_id, [room], to_write=to_write)


async def may_enter_all(
    user_id: UUID, rooms: Collection[str], *, to_write: bool = False
) -> bool:
    """`may_enter`, for several rooms: refuse unless every one of them is an
    entry in a workspace this user may read (`routes/filesystems.access`),
    and, `to_write`, change. Answers whether they may change every one.

    One query for the rooms' workspaces, then one decision per workspace
    rather than per room: a tab's rooms are nearly always all in one."""
    try:
        entries = {UUID(room) for room in rooms}
    except ValueError:
        entries = None
    levels: list[filesystems.Access | None] = []
    existing_entries: set[UUID] = set()
    if entries:
        async with db.session() as session:
            rows = (
                await session.exec(
                    select(Entry.id, Entry.workspace_id).where(col(Entry.id).in_(entries))
                )
            ).all()
            existing_entries = {entry for entry, _ in rows}
            for workspace in {workspace for _, workspace in rows}:
                levels.append(await filesystems.access(session, user_id, workspace))
    if not entries or existing_entries != entries or None in levels:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this room, or it does not exist.",
        )
    writable = all(level == "write" for level in levels)
    if to_write and not writable:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=READ_ONLY)
    return writable


@router.get("/token", operation_id="collaboration.token")
async def get_collaboration_token(
    user_id: UserIDDependency, room: str | None = None
) -> CollaborationToken:
    """Which service this deployment uses and, with `room` (an entry's id),
    what the browser needs to join that room. 403 unless the room is an
    entry in a workspace the caller may read; somebody who may only read it
    gets a token that can't change the room.

    No token before the room holds everything its file says (`Keeper.check`).
    A browser opening a file has asked for that already (`open_room`); this is
    for the tabs that come back by themselves after the service was away."""
    kind = read_collaboration_kind()
    if room is None:
        async with db.session() as session:
            return CollaborationToken(provider=kind, generation=await generation.current(session))
    writable = await may_enter(user_id, room)
    keeper = get_backend().keeper
    service = keeper.collaboration
    if isinstance(service, Liveblocks | YSweet):
        await keeper.check(room)
    if isinstance(service, Liveblocks):
        return CollaborationToken(
            provider=kind, token=await service.token(str(user_id), room, writable=writable)
        )
    if isinstance(service, YSweet):
        return CollaborationToken(
            provider=kind, client_token=await service.token(room, writable=writable)
        )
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


def _encode(data: bytes) -> str:
    return base64.b64encode(data).decode()


def _decode(text: str) -> bytes:
    """Base64 from a client, or a 422."""
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail="not base64")


@router.get("/rooms/{room}", operation_id="collaboration.room.read")
async def read_room(
    room: Annotated[str, Path()], user_id: UserIDDependency, since: str = ""
) -> RoomDifference:
    """What the room holds that a client at state vector `since` lacks, and
    where the room itself stands."""
    local = _local()
    await may_enter(user_id, room)
    update, state = await local.since(room, _decode(since) if since else b"")
    return RoomDifference(update=_encode(update), state=_encode(state))


class RoomUpdateRequest(RoomUpdate):
    room: str
    """The room: an entry's id."""


@router.post("/rooms", operation_id="collaboration.room.send")
async def send_to_room(body: RoomUpdateRequest, user_id: UserIDDependency) -> None:
    """Merge a client's update into its room, as the keeper hands one over.

    The room is in the body, not the path, so the generated client sends this
    like every other body (`request(..., "body", ...)`)."""
    _local()
    await may_enter(user_id, body.room, to_write=True)
    await get_backend().keeper.hand_over(body.room, _decode(body.update))


WATCH_SECONDS = 25.0
"""How long a watch waits for a change before answering that there was none.

Under the half minute at which proxies start closing idle requests, and long
enough that an idle tab asks about twice a minute."""

ROOMS_PER_WATCH = 256
"""Rooms one watch may name: far more files than a tab opens at once."""


class RoomWatchRequest(BaseModel):
    rooms: dict[str, str | None] = Field(min_length=1, max_length=ROOMS_PER_WATCH)
    """Each room this tab has open, and the version of it the tab last heard
    of: null for none yet."""


class RoomsChange(BaseModel):
    rooms: dict[str, str]
    """The rooms whose version is no longer the one given, with their versions
    now. Empty when none changed within `WATCH_SECONDS`."""


@router.post("/rooms/watch", operation_id="collaboration.rooms.watch")
async def watch_rooms(body: RoomWatchRequest, user_id: UserIDDependency) -> RoomsChange:
    """Answer as soon as any of these rooms has changed since the version
    given, rather than every time a tab asks.

    ONE PER TAB, for all its rooms: a browser keeps about six connections to
    a host, the workspace's event stream holds one, and a watch per open file
    would take the rest. Held open like a stream, so the admission gate waves
    it through (`utils.admission.LONG_LIVED_SUFFIXES`): it holds no connection to the
    database while it waits."""
    local = _local()
    await may_enter_all(user_id, body.rooms.keys())
    return RoomsChange(rooms=await local.watch(body.rooms, WATCH_SECONDS))
