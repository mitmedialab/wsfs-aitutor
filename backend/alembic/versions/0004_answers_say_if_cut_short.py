"""0004_answers_say_if_cut_short: an answer that was stopped, or cut off by a restart, says which

Adds `cut_short` to `wsfs_chat_answers`: `stopped` or `interrupted`, and null
for an answer that finished or failed. Nullable with no default, so no row is
rewritten: an answer given before this keeps null and its `failure`, which is
where an interrupted one said so.

The check is added NOT VALID, which reads no row and holds its lock for an
instant, and then validated, which reads them all and lets everybody write
meanwhile. The two are committed apart, so this can be cut short between them,
and is safe to run again.

Revision ID: 0004_answers_say_if_cut_short
Revises: 0003_usage_counts_thinking
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0004_answers_say_if_cut_short'
down_revision: Union[str, Sequence[str], None] = '0003_usage_counts_thinking'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column('wsfs_chat_answers', sa.Column('cut_short', sa.String(), nullable=True), if_not_exists=True)
    op.drop_constraint(
        op.f('wsfs_chat_answers_stopped_or_interrupted_check'), 'wsfs_chat_answers', type_='check', if_exists=True
    )
    op.create_check_constraint(
        op.f('wsfs_chat_answers_stopped_or_interrupted_check'), 'wsfs_chat_answers', "cut_short IN ('stopped', 'interrupted')", postgresql_not_valid=True
    )
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '5s'")
        op.execute("ALTER TABLE wsfs_chat_answers VALIDATE CONSTRAINT wsfs_chat_answers_stopped_or_interrupted_check")
        op.execute("RESET lock_timeout")


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_constraint(op.f('wsfs_chat_answers_stopped_or_interrupted_check'), 'wsfs_chat_answers', type_='check')
    op.drop_column('wsfs_chat_answers', 'cut_short')
