"""no chat endpoint: an activity no longer keeps a chat endpoint

Revision ID: no_chat_endpoint
Revises: one_work_and_activity_name
Create Date: 2026-12-18 18:00:00.000000

`course_activities.chat_endpoint` was meant to point each activity's chat
somewhere of its own. Nothing ever read it; the admin page asked for it and
stored it, and a copy carried it over. Every activity has the one tutor.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel

# revision identifiers, used by Alembic.
revision: str = 'no_chat_endpoint'
down_revision: Union[str, None] = 'one_work_and_activity_name'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.drop_column('course_activities', 'chat_endpoint')


def downgrade() -> None:
    op.add_column(
        'course_activities',
        sa.Column('chat_endpoint', sqlmodel.sql.sqltypes.AutoString(), nullable=False, server_default=''),
    )
    op.alter_column('course_activities', 'chat_endpoint', server_default=None)
