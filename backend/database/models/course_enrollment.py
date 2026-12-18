from database.models.course import WithCourseReference
from database.models.user import WithUserReference
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlalchemy import CheckConstraint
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
    )

    role: str = Field(
        nullable=False,
        default="student",
        sa_column_kwargs={"server_default": "student"},
        description="`student`, `assistant` or `instructor`, in this course only.",
    )
