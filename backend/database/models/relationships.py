from database.models.course_event import CourseEvent, WithCourseEventReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import select, and_
from sqlmodel.ext.asyncio.session import AsyncSession


class CoursEventAssociation(
    WithCourseEventReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """Shows the work of one activity (`supporting_course_event_id`) beside
    another's (`course_event_id`).

    TODO: Rename to CourseEventToCourseEvent. Also note misspelling in cours(e).
    """

    supporting_course_event_id: ID = ForeignKeyField(
        CourseEvent,
        nullable=False,
        description="The id of the associated course event.",
    )

    @classmethod
    async def Get_Associations(cls, db_session: AsyncSession, course_event_id: ID):
        """The activities whose work is shown beside this one's."""
        return (
            await db_session.exec(
                select(CourseEvent)
                .join(
                    CoursEventAssociation,
                    and_(
                        CoursEventAssociation.supporting_course_event_id
                        == CourseEvent.id
                    ),
                )
                .where(CoursEventAssociation.course_event_id == course_event_id)
            )
        ).all()
