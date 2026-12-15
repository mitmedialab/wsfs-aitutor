"""What a browser needs to join a file's room, whichever service carries it.

`GET /collaboration/token` answers which service this deployment uses
(`COLLABORATION`), and with `?room=` also what that service's browser client
needs for that one room: a Liveblocks token, a Y-Sweet client token, or
nothing at all under `none`. The browser picks its provider from the answer.

UNDER `none` the rooms are this backend's own (`wsfs.collaboration.Local`),
and the two routes under `/collaboration/rooms` are the whole of the browser's
connection to them: read what it lacks, send what it typed. Updates travel as
base64 in JSON, like everything else the generated client sends.

A ROOM IS AN ENTRY, and only somebody subscribed to that entry's workspace may
have a token for it or read it -- the same gate as every other workspace route.
"""

from __future__ import annotations

import base64
import binascii
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Path, status
from pydantic import BaseModel
from sqlmodel import col, select

from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from routes.dependencies import UserIDDependency
from wsfs.backend import get_backend
from wsfs.collaboration import Kind, Liveblocks, Local, YSweet, chosen, generation
from wsfs.models import Entry

router = APIRouter(prefix="/collaboration")


class CollaborationToken(BaseModel):
    provider: Kind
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
    try:
        entry = UUID(room)
    except ValueError:
        entry = None
    allowed = None
    if entry is not None:
        async with db.session() as session:
            allowed = (
                await session.exec(
                    select(WorkspaceSubscription.id)
                    .join(Entry, col(Entry.workspace_id) == col(WorkspaceSubscription.workspace_id))
                    .where(col(Entry.id) == entry)
                    .where(col(WorkspaceSubscription.user_id) == user_id)
                )
            ).first()
    if allowed is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this room, or it does not exist.",
        )


@router.get("/token", operation_id="collaboration.token")
async def collaboration_token(
    user_id: UserIDDependency, room: str | None = None
) -> CollaborationToken:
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


@router.post("/rooms", operation_id="collaboration.room.send")
async def room_send(body: RoomSent, user_id: UserIDDependency) -> None:
    """Merge a client's update into its room, as the keeper hands one over.

    The room is in the body, not the path, so the generated client sends this
    like every other body (`request(..., "body", ...)`)."""
    _local()
    await may_enter(user_id, body.room)
    await get_backend().keeper.hand_over(body.room, _decoded(body.update))
