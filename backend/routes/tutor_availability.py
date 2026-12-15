"""Whether the tutor answers, per course event."""

from uuid import UUID

from database.models.course_event import CourseEvent
from database.models.workspace import Workspace
from database.root import db

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

DEFAULT_MESSAGE = "The tutor is currently unavailable"
"""What a student is told when the tutor is off for their activity."""


async def course_event_of_workspace(
    session: AsyncSession, workspace_id: UUID
) -> CourseEvent | None:
    """The activity a workspace belongs to; None if there is no such workspace."""
    return (
        await session.exec(
            select(CourseEvent)
            .join(Workspace, col(Workspace.course_event_id) == col(CourseEvent.id))
            .where(col(Workspace.id) == workspace_id)
        )
    ).one_or_none()


async def unavailable_for(user_id: UUID, workspace_id: UUID) -> str | None:
    """The refusal to show this student, or None to let the question through.

    Keyed on the workspace rather than the student's enrolments: a person can
    be in several courses and the question belongs to one of them. The
    workspace's course event decides, through `WorkspaceConfig.tutor_enabled`,
    so an instructor can switch the tutor off for one activity (an exam, say).
    """
    async with db.session() as session:
        course_event = await course_event_of_workspace(session, workspace_id)
        if course_event is None or course_event.workspace_config is None:
            return None
        if course_event.workspace_config.tutor_enabled:
            return None
        return DEFAULT_MESSAGE
