"""chat choices: what a person did with each change the tutor offered

Revision ID: chat_choices
Revises: no_chat_endpoint
Create Date: 2026-12-18 08:57:36.509536

A change the tutor offers is a card with Apply and Dismiss. Which one the
person pressed is kept in `wsfs_chat_choices`, one row per card, against the
question whose answer offered it, so a reload shows the card as it was left
(`ChatChoice` in `llms/tutor/models.py`). A new table, empty at first: a card
pressed before this revision offers its change again until it is pressed
again. Its downgrade drops the table and what it held.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'chat_choices'
down_revision: Union[str, None] = 'no_chat_endpoint'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('wsfs_chat_choices',
    sa.Column('timestamp', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('message_id', sa.Uuid(), nullable=False),
    sa.Column('call', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('choice', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.CheckConstraint("choice IN ('applied', 'dismissed')", name=op.f('wsfs_chat_choices_applied_or_dismissed_check')),
    sa.ForeignKeyConstraint(['message_id'], ['wsfs_chat_asked.id'], name=op.f('wsfs_chat_choices_message_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_chat_choices_pkey')),
    sa.UniqueConstraint('message_id', 'call', name=op.f('wsfs_chat_choices_message_id_key'))
    )
    op.create_index(op.f('ix_wsfs_chat_choices_id'), 'wsfs_chat_choices', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_chat_choices_message_id'), 'wsfs_chat_choices', ['message_id'], unique=False)
    op.create_index(op.f('ix_wsfs_chat_choices_timestamp'), 'wsfs_chat_choices', ['timestamp'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_wsfs_chat_choices_timestamp'), table_name='wsfs_chat_choices')
    op.drop_index(op.f('ix_wsfs_chat_choices_message_id'), table_name='wsfs_chat_choices')
    op.drop_index(op.f('ix_wsfs_chat_choices_id'), table_name='wsfs_chat_choices')
    op.drop_table('wsfs_chat_choices')
