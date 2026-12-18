"""The files the app acts on when they are written (`wsfs/watch.py`).

`WATCHES` names them: which file, at the root of which kind of workspace, and
what its text is made into. Today they are the course's and each activity's
settings (`routes/settings_files.py`). `KINDS` is how the watcher learns a workspace's
kind. Both are read once, when the file system's backend is built
(`wsfs/backend.py`).
"""

from __future__ import annotations

from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.workspace import Workspace
from routes import settings_files
from wsfs.watch import Watch


class _Kinds:
    """Workspace kinds, from the host's `workspaces` table."""

    async def kind_of(self, session: AsyncSession, workspace_id: UUID) -> str | None:
        return (
            await session.exec(select(Workspace.kind).where(col(Workspace.id) == workspace_id))
        ).first()

    async def of_kind(self, session: AsyncSession, kind: str) -> list[UUID]:
        return list(
            (await session.exec(select(Workspace.id).where(col(Workspace.kind) == kind))).all()
        )


KINDS = _Kinds()

WATCHES: tuple[Watch, ...] = settings_files.WATCHES
"""`/course/settings.json` and `/activity/settings.json`."""
