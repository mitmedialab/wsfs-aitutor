# The one place `SQLModel.metadata` is assigned. The assignment REPLACES the
# registry rather than configuring it, so any table defined before it runs is
# stranded in the abandoned one. A second copy of this file used to live in
# `database/sqlmodel_utils/` (run by the old wsfs `postgres.db`), and whichever
# ran last won: that is how `workspaces` and `wsfs_entries` once ended up in
# different registries, and why a foreign key between them could not be
# resolved. `database/models/__init__.py` imports this module first, and
# `database.root` imports it, so it runs before any model is defined.

from sqlalchemy import MetaData
from sqlmodel import SQLModel

SQLModel.metadata = MetaData(
    naming_convention={
        # indexes
        "ix": "ix_%(column_0_label)s",
        # unique constraints
        "uq": "%(table_name)s_%(column_0_name)s_key",
        # check constraints
        "ck": "%(table_name)s_%(constraint_name)s_check",
        # foreign keys
        "fk": "%(table_name)s_%(column_0_name)s_fkey",
        # primary keys
        "pk": "%(table_name)s_pkey",
    }
)
