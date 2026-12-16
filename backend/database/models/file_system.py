from database.models.course_event import WithCourseEventReference
from database.models.workspace import WithWorkspaceReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.tablenames import tablename

from sqlalchemy import UniqueConstraint
from sqlalchemy.sql.schema import SchemaItem
from sqlmodel import SQLModel, and_

from abc import ABC as IsAbstractClass
from typing import ClassVar


class StarterFile(
    WithCourseEventReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """A file the server gives every workspace in an activity, once.

    Given on the owner's next open (`/workspace/default`), new workspace or
    old, and recorded in `StarterFilePlacement`, so a file an admin adds later
    reaches workspaces that already exist, and a file a student deleted,
    renamed or moved is not given again. Changing `content` changes nothing
    in a workspace already given the file. See `routes/workspace/starter_files.py`.
    """

    path: str
    """Where the file goes in a workspace, `/`-separated; folders along the
    way are made."""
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


class StarterFilePlacement(
    WithStarterFileReference,
    WithWorkspaceReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """One starter file, given to one workspace.

    A row means the server offered the file to the workspace, whatever came
    of it: placed, found there already with that text, or refused -- most
    often because the path already held the student's own file, which is
    never overwritten. Nothing offers it again. Deleting either side deletes
    the row.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("workspace_id", "starter_file_id"),
    )
    """One row per pair, which is what lets two tabs opening a workspace at
    once both record a placement (`ON CONFLICT DO NOTHING`)."""
