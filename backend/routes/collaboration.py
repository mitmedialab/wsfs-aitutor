"""Letting a browser join a file's room at the documents' host (`wsfs/host.py`).

`GET /collaboration/token?room=` answers where the host is and a token for that
one room, which the host checks by itself. A ROOM IS A FILE'S
(`wsfs.host.name_room`), and only somebody who may open that file's workspace
(`filesystems.access`) may have a token for it: the same gate as every other
workspace route.
"""

from __future__ import annotations

import os
from uuid import UUID

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel
from sqlmodel import col, select

from database.root import db
from routes import filesystems
from routes.dependencies import UserIDDependency
from wsfs.host import read_room, sign_token
from wsfs.models import Entry

router = APIRouter(prefix="/collaboration")


class CollaborationToken(BaseModel):
    """What a browser needs to join a room."""

    url: str | None = None
    """Where the documents' host is, for a browser (`HOCUSPOCUS_PUBLIC_URL`).
    Null where that is this page's own host, at `/collaboration`."""
    token: str | None = None
    """Lets this person into the room, for ten minutes (`TOKEN_SECONDS`). Null
    when none was asked for."""
    writable: bool = False
    """Whether they may type in it."""


async def may_enter(user_id: UUID, room: str) -> bool:
    """Refuse unless the room is of a file in a workspace this person may read.
    Answers whether they may change it."""
    level: filesystems.Access | None = None
    try:
        entry, _ = read_room(room)
    except ValueError:
        entry = None
    if entry is not None:
        async with db.reading() as session:
            workspace = (await session.exec(select(Entry.workspace_id).where(col(Entry.id) == entry))).first()
            if workspace is not None:
                level = await filesystems.access(session, user_id, workspace)
    if level is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this room, or it does not exist.",
        )
    return level == "write"


@router.get("/token", operation_id="collaboration.token")
async def get_collaboration_token(user_id: UserIDDependency, room: str | None = None) -> CollaborationToken:
    """Where the documents' host is and, with `room` (`wsfs.host.name_room`),
    a token to join that room with. 403 unless the room is of a file in a
    workspace the caller may read. Somebody who may only read it gets a token
    that can't change the room."""
    url = os.environ.get("HOCUSPOCUS_PUBLIC_URL") or None
    if room is None:
        return CollaborationToken(url=url)
    writable = await may_enter(user_id, room)
    return CollaborationToken(url=url, token=sign_token(room, user_id, writable=writable), writable=writable)
