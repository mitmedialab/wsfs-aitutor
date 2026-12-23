"""Who may store a file's bytes, and how many in a day.

ANYBODY WHO MAY READ A WORKSPACE stores some, because a reader has three uses
for it: the pictures that go with a question to the tutor, what a run of
theirs printed or drew (a reader's runs are recorded), and the bytes of a
change that is then refused. Refused changes are kept whole, so somebody whose
workspace was made read-only while they worked still has the file they added
on the server.

SO THERE IS A LIMIT INSTEAD. Stored bytes are never deleted, and a guest link
can reach anybody: without one, whoever holds a link can fill the disk, and on
a full disk nobody's work is saved.
"""

from __future__ import annotations

import os
from collections.abc import Hashable
from dataclasses import dataclass
from typing import Annotated, final

from fastapi import Depends
from fastapi import Path as APIPath
from sqlmodel import col, select

from database.models.user import User
from database.root import db
from database.sqlmodel_utils.associations import ID, get_id
from routes.dependencies import Reach, authorize_workspace_reach
from utils.time import now

MB = 2**20


def _allowed(setting: str, default: int) -> int:
    """The bytes a setting allows; 0 for no limit."""
    return int(os.getenv(setting) or default) * MB


@final
class Tally:
    """Bytes stored today (UTC), by whom.

    IN MEMORY: one process serves the app. A restart forgets, which at worst
    allows a day's bytes again."""

    def __init__(self) -> None:
        self._day = now().date()
        self._stored: dict[Hashable, int] = {}

    def add(self, size: int, limits: dict[Hashable, int]) -> int | None:
        """Count `size` against every one of `limits`; or against none, and
        return the one it would pass."""
        today = now().date()
        if today != self._day:
            self._day, self._stored = today, {}
        for who, limit in limits.items():
            if limit and self._stored.get(who, 0) + size > limit:
                return limit
        for who in limits:
            self._stored[who] = self._stored.get(who, 0) + size
        return None


tally = Tally()


@dataclass(frozen=True)
class Storer:
    """Somebody who may store bytes in a workspace."""

    user_id: ID
    writable: bool
    """Whether they may change the workspace, or only read it."""
    limits: dict[Hashable, int]

    def refusal(self, size: int) -> str | None:
        """Why they may not store `size` more bytes today, for them to read;
        or None, and the bytes are counted. BEFORE THEY ARE READ, so that many
        uploads at once can't each find room: `forget` those that never came."""
        passed = tally.add(size, self.limits)
        if passed is None:
            return None
        return f"That passes the {passed // MB:,} MB that may be stored in a day. Try again tomorrow."

    def forget(self, size: int) -> None:
        tally.add(-size, self.limits)


async def authorize_storing(
    workspace_id: Annotated[ID, APIPath()],
    reach: Annotated[Reach, Depends(authorize_workspace_reach)],
) -> Storer:
    """Whoever may read the workspace, and what they may store in a day:

    - `DAILY_UPLOAD_MB` (1024) for somebody who may change it;
    - `DAILY_UPLOAD_MB_GUESTS` (200) for a guest, and for a reader, whose uses
      are small;
    - and for all the guests of one workspace together, what one person may:
      a new guest account is one click away.

    Its own connection, for the reasons `authorize_workspace_access` gives.
    """
    async with db.session() as session:
        is_guest = (await session.exec(select(User.guest).where(col(User.id) == reach.user_id))).first()
    full, small = _allowed("DAILY_UPLOAD_MB", 1024), _allowed("DAILY_UPLOAD_MB_GUESTS", 200)
    limits: dict[Hashable, int] = {reach.user_id: full if reach.writable and not is_guest else small}
    if is_guest:
        limits["guests", workspace_id] = full
    return Storer(reach.user_id, reach.writable, limits)
