"""0003_usage_counts_thinking: an answer's usage says how much was thinking, and how much was cached for an hour

Adds `thinking_tokens` and `cache_write_1h_tokens` to `wsfs_chat_usage`, both
nullable with no default, so no row is rewritten: an answer given before this
keeps null in both, which says nobody counted, not zero. Its cost is then
worked out with every cache write at the five-minute price, which is what
they were.

Revision ID: 0003_usage_counts_thinking
Revises: 0002_copied_pictures_shown
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0003_usage_counts_thinking'
down_revision: Union[str, Sequence[str], None] = '0002_copied_pictures_shown'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column('wsfs_chat_usage', sa.Column('thinking_tokens', sa.Integer(), nullable=True))
    op.add_column('wsfs_chat_usage', sa.Column('cache_write_1h_tokens', sa.Integer(), nullable=True))


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_column('wsfs_chat_usage', 'cache_write_1h_tokens')
    op.drop_column('wsfs_chat_usage', 'thinking_tokens')
