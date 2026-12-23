"""0005_answers_kept_as_given: what has been said of an answer that is still being given

Adds `wsfs_chat_said_so_far`, which holds rows only while an answer is being
given: a server that dies in the middle of one leaves them, and the next start
writes them down as an answer that was interrupted.

An empty table with one foreign key, so nothing is read, and the locks (on it,
and on the questions it points at) are held for an instant.

Revision ID: 0005_answers_kept_as_given
Revises: 0004_answers_say_if_cut_short
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision: str = '0005_answers_kept_as_given'
down_revision: Union[str, Sequence[str], None] = '0004_answers_say_if_cut_short'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.create_table(
        'wsfs_chat_said_so_far',
        sa.Column('message_id', sa.Uuid(), nullable=False),
        sa.Column('position', sa.Integer(), nullable=False),
        sa.Column('said', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('timestamp', sa.TIMESTAMP(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['message_id'], ['wsfs_chat_questions.id'], name=op.f('wsfs_chat_said_so_far_message_id_fkey'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('message_id', 'position', name=op.f('wsfs_chat_said_so_far_pkey')),
    )


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_table('wsfs_chat_said_so_far')
