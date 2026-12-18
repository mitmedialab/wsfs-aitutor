"""The files the app acts on when they are written (`wsfs/watch.py`).

`WATCHES` names them: which file, at the root of which kind of workspace, what
it is called, and what its text is made into. Today they are the course's and
each activity's settings (`routes/settings_files.py`). `KINDS` is how the
watcher learns a workspace's kind, and `PEOPLE` how it says who saved a
version. All three are read once, when the file system's backend is built
(`wsfs/backend.py`).
"""

from __future__ import annotations

from collections.abc import Collection
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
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


class _People:
    """A person as the app's chrome shows them: by their email, and a guest,
    whose email is made up, as a guest (`lib/account.ts`, `displayNameOf`)."""

    async def describe_people(self, session: AsyncSession, users: Collection[UUID]) -> dict[UUID, str]:
        if not users:
            return {}
        rows = (
            await session.exec(select(User.id, User.email, User.guest).where(col(User.id).in_(list(users))))
        ).all()
        return {user: "a guest" if guest else email for user, email, guest in rows}

    async def tells(self, session: AsyncSession, workspace_id: UUID, viewer: UUID) -> bool:
        """Everybody who may read the workspace, except somebody let in by a
        guest link, who is not told even the owner's email when they open the
        work (`FILESYSTEMS.md`, "Sharing a person's work")."""
        by_guest_link = (
            await session.exec(
                select(WorkspaceSubscription.by_guest_link)
                .where(col(WorkspaceSubscription.workspace_id) == workspace_id)
                .where(col(WorkspaceSubscription.user_id) == viewer)
            )
        ).first()
        return not by_guest_link


PEOPLE = _People()

WATCHES: tuple[Watch, ...] = settings_files.WATCHES
"""`/course/settings.json` and `/activity/settings.json`."""
