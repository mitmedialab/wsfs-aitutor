"""release dates: when an activity opens to students, apart from when it was made

Revision ID: release_dates
Revises: workspace_kinds
Create Date: 2026-12-17 14:00:00.000000

Until now `course_events.timestamp` meant two things: when the row was made
(as on every table) and when students may open the activity. The second
moves to `released_at`, copied from `timestamp` here, so every activity opens
when it did before. `time_zone` is the IANA zone staff set the release in;
existing rows get `UTC`, which is how they were entered.

From here `timestamp` is only when a row was made. Downgrading copies
`released_at` back into `timestamp`, because the code before this revision
reads `timestamp` as the release: an activity set to open next week still
does. The creation times of rows made after this revision are lost then.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'release_dates'
down_revision: Union[str, None] = 'workspace_kinds'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('course_events', sa.Column('released_at', sa.TIMESTAMP(timezone=True), nullable=True))
    op.execute('UPDATE course_events SET released_at = "timestamp"')
    op.alter_column('course_events', 'released_at', existing_type=sa.TIMESTAMP(timezone=True), nullable=False)
    op.create_index(op.f('ix_course_events_released_at'), 'course_events', ['released_at'], unique=False)
    op.add_column('course_events', sa.Column('time_zone', sqlmodel.sql.sqltypes.AutoString(), server_default='UTC', nullable=False))


def downgrade() -> None:
    op.execute('UPDATE course_events SET "timestamp" = released_at')
    op.drop_column('course_events', 'time_zone')
    op.drop_index(op.f('ix_course_events_released_at'), table_name='course_events')
    op.drop_column('course_events', 'released_at')
