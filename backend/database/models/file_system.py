from database.models.workspace import Workspace, WithWorkspaceReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.tablenames import tablename

from sqlalchemy import UniqueConstraint
from sqlalchemy.sql.schema import SchemaItem

from typing import ClassVar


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
    means it was offered, whatever came of it: placed, found there already
    with that text, or refused, most often because the path already held the
    student's own file, which is never overwritten. So a file the student
    deleted, renamed or moved is not given again. Deleting either side
    deletes the row. See `routes/workspace/starter_files.py`.
    """

    source_entry_id: ID = ForeignKeyField("wsfs_entries", ondelete="CASCADE")
    """The file's entry in the activity's files."""

    workspace_id: ID = ForeignKeyField(Workspace, index=False, ondelete="CASCADE", description="The id of the associated workspace.")
    """Indexed by the unique pair below, which it leads: one index, not two."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("workspace_id", "source_entry_id"),
    )
    """One row per pair, which is what lets two tabs opening a workspace at
    once both record it (`ON CONFLICT DO NOTHING`)."""
