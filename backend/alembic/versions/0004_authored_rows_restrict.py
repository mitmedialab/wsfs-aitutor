"""authored rows restrict: a log row's author cannot be deleted from under it

Audit finding F8 (storage report, ST3). The five logs (`wsfs_names`,
`wsfs_parentage`, `wsfs_deletions`, `wsfs_text_content`, `wsfs_blob_content`)
referenced `users` with ON DELETE CASCADE, so deleting a user deleted every
row they wrote, including rows in OTHER people's files (shared workspaces,
tutor edits). A text file is a delta chain folded through all its rows, so
that left the file unreadable. The foreign keys become ON DELETE RESTRICT.

WHAT CHANGES FOR AN OPERATOR: deleting a user who authored any log row is
refused, even when every such row is in their own workspaces (Postgres checks
the RESTRICT before the cascade from `workspaces` has removed them). Delete the
person's workspaces first, then the user; rows they wrote elsewhere must be
reassigned (to a placeholder account) on purpose. No route deletes users today.

NO DATA CHANGES. Each foreign key is dropped and re-added NOT VALID (a brief
lock, no scan), then VALIDATEd, which scans the table under SHARE UPDATE
EXCLUSIVE and so does not block saves. Every existing row already satisfies
it: the old constraint held the same rule. lock_timeout 5 s (MIGRATIONS.md
rule 8).

Revision ID: 0004_authored_rows_restrict
Revises: 0003_chat_question_caller_text
"""
from typing import Sequence, Union

from alembic import op

revision: str = "0004_authored_rows_restrict"
down_revision: Union[str, None] = "0003_chat_question_caller_text"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

LOGS = ("wsfs_names", "wsfs_parentage", "wsfs_deletions", "wsfs_text_content", "wsfs_blob_content")


def _point(ondelete: str) -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    for table in LOGS:
        name = f"{table}_user_id_fkey"
        op.drop_constraint(name, table, type_="foreignkey")
        op.create_foreign_key(
            name, table, "users", ["user_id"], ["id"], ondelete=ondelete, postgresql_not_valid=True
        )
        op.execute(f"ALTER TABLE {table} VALIDATE CONSTRAINT {name}")


def upgrade() -> None:
    _point("RESTRICT")


def downgrade() -> None:
    _point("CASCADE")
