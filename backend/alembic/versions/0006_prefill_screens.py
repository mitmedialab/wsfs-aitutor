"""Each answer's prefill keeps the screen it chose from: `wsfs_chat_prefills.screen`.

Revision ID: 0006_prefill_screens
Revises: 0005_chat_prefills

One nullable column, no default: Postgres adds it without rewriting the table
or touching a row, and every row written before it reads NULL ("not kept"),
which is what it was. The only lock is the brief one ADD COLUMN takes, and it
gives up after 5 s rather than queue behind open transactions on the table
(MIGRATIONS.md rule 8).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "0006_prefill_screens"
down_revision: Union[str, None] = "0005_chat_prefills"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column("wsfs_chat_prefills", sa.Column("screen", postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column("wsfs_chat_prefills", "screen")
