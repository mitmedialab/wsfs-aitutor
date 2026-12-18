from database.models.course_activity import WithActivityReference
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
    WithActivityReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """A file the server gave every workspace in an activity, once: how
    starter files were kept before they were the activity's own files
    (`GivenStarterFile`). Left only until `routes/settings_files.ensure` moves
    an activity's into its `/activity` and its settings, which it does the
    first time the activity's settings file is made.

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


class GivenStarterFile(
    WithWorkspaceReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """One file of an activity's own files (`/activity`), given to one
    person's work as a starter file.

    Keyed by the file's ENTRY in `/activity`, not its path: a file staff
    rename there is still the one already given, and a file deleted there
    and made again is a new one, given again (where the path is free). A row
    means it was offered, whatever came of it, as with `StarterFilePlacement`,
    so a file the student deleted, renamed or moved is not given again. See
    `routes/workspace/starter_files.py`.
    """

    source_entry_id: ID = ForeignKeyField("wsfs_entries")
    """The file's entry in the activity's files."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("workspace_id", "source_entry_id"),
    )
