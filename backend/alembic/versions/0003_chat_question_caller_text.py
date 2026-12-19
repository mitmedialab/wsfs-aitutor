"""What a caller sent with a question beside its text: `system` and `context`.

Revision ID: 0003_chat_question_caller_text
Revises: 0002_one_membership_each

Two nullable columns with no default: a catalog change only, no rewrite. The
lock it needs is brief, but it queues behind every open transaction on the
table, so it gives up after 5 s rather than stall saves (MIGRATIONS.md rule 8).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel
import sqlmodel.sql.sqltypes

revision: str = "0003_chat_question_caller_text"
down_revision: Union[str, None] = "0002_one_membership_each"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column("wsfs_chat_questions", sa.Column("system", sqlmodel.sql.sqltypes.AutoString(), nullable=True))
    op.add_column("wsfs_chat_questions", sa.Column("context", sqlmodel.sql.sqltypes.AutoString(), nullable=True))


def downgrade() -> None:
    op.drop_column("wsfs_chat_questions", "context")
    op.drop_column("wsfs_chat_questions", "system")
