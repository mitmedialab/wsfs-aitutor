from database.models.course_event import WithCourseEventReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.tablenames import tablename

from sqlmodel import SQLModel, and_

from abc import ABC as IsAbstractClass


class StarterFile(
    WithCourseEventReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """A file every new workspace in an activity starts with."""

    path: str
    content: str


class WithStarterFileReference(SQLModel, IsAbstractClass):
    starter_file_id: ID = ForeignKeyField(
        StarterFile,
        nullable=False,
        description="The id of the starter file.",
        index=True,
    )
    

    @classmethod
    def MatchToStarterFile(cls):
        return and_(cls.starter_file_id == StarterFile.id)


class StarterFileMetaData(
    WithStarterFileReference,
    Factory,
    tablename("singular"),
    table=True,
):
    """Text an instructor attaches to a starter file, read by the client."""

    content: str
