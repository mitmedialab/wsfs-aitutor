from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import Field, SQLModel, and_

from abc import ABC as IsAbstractClass
from typing import Optional


class Course(Factory, tablename("plural"), table=True):
    """A course: people are enrolled in it (`CourseEnrollment`) and its
    activities are `CourseEvent`s. Its name is unique."""

    name: str = Field(
        unique=True,
        index=True,
        nullable=False,
        description="Human readble / display name of the course.",
    )

    description: Optional[str] = Field(description="A description of the course.")

    def description_or_default(self) -> str:
        """The description, or a stock sentence naming the course."""
        return (
            self.description
            if self.description is not None
            else f"Intro tp python programming course called {self.name}"
        )


class WithCourseReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to a course."""

    course_id: ID = ForeignKeyField(
        Course,
        nullable=False,
        description="The id of the associated course.",
    )
    """The id of the associated course."""

    @classmethod
    def MatchToCourse(cls):
        """The join condition to `Course`: `.join(Course, X.MatchToCourse())`."""
        return and_(cls.course_id == Course.id)
