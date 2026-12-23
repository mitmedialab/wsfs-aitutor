from database.models.course_activity import CourseActivity, WithActivityReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import select, and_
from sqlmodel.ext.asyncio.session import AsyncSession


class ActivityAssociation(
    WithActivityReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """Shows the work of one activity (`supporting_activity_id`) beside
    another's (`activity_id`)."""

    supporting_activity_id: ID = ForeignKeyField(
        CourseActivity,
        nullable=False,
        description="The id of the associated activity.",
        ondelete="CASCADE",
    )

    @classmethod
    async def Get_Associations(cls, db_session: AsyncSession, activity_id: ID):
        """The activities whose work is shown beside this one's."""
        return (
            await db_session.exec(
                select(CourseActivity)
                .join(
                    ActivityAssociation,
                    and_(
                        ActivityAssociation.supporting_activity_id
                        == CourseActivity.id
                    ),
                )
                .where(ActivityAssociation.activity_id == activity_id)
            )
        ).all()
