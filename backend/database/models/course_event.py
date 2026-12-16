from database.models.user import WithUserReference
from database.models.course import WithCourseReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField, WithTime
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.columns import PydanticAsJSONColumn
from utils.cache import LruCache

from pydantic import BaseModel
from sqlmodel import Field, SQLModel, and_, select, Column
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from typing import Annotated, ClassVar, Optional


class WorkspaceConfig(BaseModel):
    """Settings an instructor sets per course event (activity), stored as JSON.

    Add a field here for anything an experiment needs to switch per activity:
    a new field with a default needs no migration, since rows written before it
    existed read back with the default.
    """

    tutor_enabled: bool = True
    """Whether the tutor answers in this activity's workspaces. Off, a question
    is answered with a short refusal instead (see `routes/tutor_availability.py`)
    -- for an exam, say."""


class CourseEvent(
    WithCourseReference,
    WithTime,
    Factory,
    tablename("plural"),
    table=True,
):
    name: str = Field(nullable=False, description="The name of the course event.")

    description: str = Field(nullable=False, description="A description of the event.")

    chat_endpoint: str = Field(
        nullable=False,
        description="The endpoint for the chat associated with the event.",
    )
    """
    @deprecated thought that it would be used to specify different chat endpoints for different course events, 
    but that seems now better suited for the workspace config (if that is even necessary)
    """

    peer_to_peer: bool = Field(
        default=False,
        description="Whether the event can be shared peer-to-peer or not.",
    )

    workspace_config: Optional[WorkspaceConfig] = Field(
        default=None,
        sa_column=Column(PydanticAsJSONColumn(WorkspaceConfig, none_as_null=False), nullable=True),
    )

    peer_to_peer_cache: ClassVar = LruCache[bool](100)

    @classmethod
    async def Supports_Peer_to_Peer(cls, db_session: AsyncSession, course_event_id: ID):
        if cls.peer_to_peer_cache.has(course_event_id):
            value = cls.peer_to_peer_cache.get(course_event_id)
            return value if value is not None else False

        course_event = (
            await db_session.exec(select(cls).where(cls.id == course_event_id))
        ).one_or_none()
        if not course_event:
            raise Exception(f"Course event with id {course_event_id} not found.")
        cls.peer_to_peer_cache.insert(course_event_id, course_event.peer_to_peer)
        return course_event.peer_to_peer

    @classmethod
    async def Get_Config(
        cls, db_session: AsyncSession, course_event_id: ID
    ) -> Optional[WorkspaceConfig]:
        course_event = (
            await db_session.exec(select(cls).where(cls.id == course_event_id))
        ).one_or_none()
        if not course_event:
            raise Exception(f"Course event with id {course_event_id} not found.")
        return course_event.workspace_config


class WithCourseEventReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to a course event."""

    course_event_id: ID = ForeignKeyField(
        CourseEvent,
        nullable=False,
        description="The id of the associated course event.",
    )
    """The id of the associated course event."""

    @classmethod
    def MatchToCourseEvent(cls):
        return and_(cls.course_event_id == CourseEvent.id)


class CourseEventRoleAccessBlock(
    WithCourseEventReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """
    A model that represents a restriction on the access to a course event based on a role.

    If a model exists for a given role tied to a course event, then that role CANNOT access the course event.
    """

    role: str = Field(
        nullable=False,
        description="A role that is restricted from accessing the course event.",
    )


class CourseEventUserAccessBlock(
    WithCourseEventReference,
    WithUserReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """
    A model that represents a restriction on the access to a course event based on a user.

    If a model exists for a given user tied to a course event, then that user CANNOT access the course event.
    """

    pass


class CourseEventSlug(
    WithCourseEventReference,
    Factory,
    tablename("plural"),
    table=True,
):
    slug: str = Field(
        nullable=False,
        unique=True,
        description="The slug for the course event.",
        index=True,
    )
