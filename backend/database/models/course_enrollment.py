from database.models.course import WithCourseReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.models.user import User, WithUserReference
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlalchemy import CheckConstraint, Index
from sqlalchemy.schema import SchemaItem
from sqlmodel import Field

from typing import ClassVar, Literal, get_args

CourseRole = Literal["student", "assistant", "instructor"]
"""What somebody is in one course. Kept on their enrollment, so being enrolled
always means having a role there, and a role never reaches past its course.
`routes/roles.py` is where these are read."""

COURSE_ROLES: tuple[CourseRole, ...] = get_args(CourseRole)


class CourseEnrollment(
    WithUserReference,
    WithCourseReference,
    Factory,
    tablename("plural"),
    table=True,
):
    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        CheckConstraint(
            "role IN ('student', 'assistant', 'instructor')",
            name="role",
        ),
        # One enrollment per person per course: a second one made every later
        # `role_in_course` a coin toss and `.one()` a 500 (migration 0002).
        Index("ix_course_enrollments_one_per_person", "user_id", "course_id", unique=True),
    )

    user_id: ID = ForeignKeyField(User, index=False, ondelete="CASCADE", description="The id of the user associated with this item.")
    """Indexed by `..._one_per_person`, which it leads: one index, not two."""

    role: str = Field(
        nullable=False,
        default="student",
        sa_column_kwargs={"server_default": "student"},
        description="`student`, `assistant` or `instructor`, in this course only.",
    )
