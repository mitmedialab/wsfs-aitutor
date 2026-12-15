from sqlalchemy import null
from database.models.user import User, WithUserReference
from database.models.course_event import WithCourseEventReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from utils.cache import LruCache

from sqlmodel import Field, Relationship, SQLModel, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel.sql.expression import SelectOfScalar

from abc import ABC as IsAbstractClass
from typing import Annotated, ClassVar, Dict, Literal


class Workspace(
    WithCourseEventReference,
    WithUserReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """One person's files and tutor conversation in one activity.

    `user_id` is its owner. Who else may open it is who holds a
    `WorkspaceSubscription` to it, which joining a shared one makes.
    """

    shared: bool = Field(
        default=False,
        description="Whether the workspace is shared with other users.",
    )

    force_readonly_for_others: bool | None = Field(
        nullable=True,  # TODO: remove once all have been back-filled and make type only `bool`
        default=False,
        description="Whether or not the shared assets of the workspace can be edited by non-owners",
    )

    shared_cache: ClassVar = LruCache[bool](50)

    name: str = Field(nullable=False, description="The name of the workspace.")

    async def share(self, session: AsyncSession, commit=True):
        """Share it, so others may join it. Nothing unshares a workspace."""
        self.shared = True
        Workspace.shared_cache.insert(self.id, True)
        if commit:
            await session.commit()

    @classmethod
    async def Is_Shared(
        cls, session: AsyncSession, workspace_id: ID, raise_on_not_found: bool = False
    ) -> bool:
        """Whether a workspace is shared; False for none, unless
        `raise_on_not_found`. A True is cached for the life of the process,
        which is safe only because nothing unshares."""
        if cls.shared_cache.has(workspace_id):
            return cls.shared_cache.get(workspace_id)  # type: ignore
        query = select(Workspace.shared).where(Workspace.id == workspace_id)
        value = (await session.exec(query)).one_or_none()
        if value is None:
            if raise_on_not_found:
                raise ValueError(f"Workspace with id {workspace_id} not found.")
            return False
        cls.shared_cache.insert(workspace_id, value)
        return value

    @property
    def owner_id(self):
        """`user_id`, by what it means."""
        return self.user_id


class WithWorkspaceReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to a workspace."""

    workspace_id: ID = ForeignKeyField(
        Workspace,
        nullable=False,
        description="The id of the associated workspace.",
    )
    """The id of the associated workspace."""

    @classmethod
    def MatchToWorkspace(cls):
        """The join condition to `Workspace`."""
        return and_(cls.workspace_id == Workspace.id)
