"""tutor settings: how the tutor behaves, per course

Revision ID: tutor_settings
Revises: guest_links
Create Date: 2026-12-17 20:00:00.000000

One column, `courses.tutor_config`: the course's tutor settings
(`TutorConfig`) as JSON, null for the defaults, which leaves every existing
course as it was.

An activity's tutor settings are `tutor` in its `workspace_config` JSON, which
needs no column: settings stored before it read back with nothing set, so the
course's hold.

Downgrading drops the column, and with it every course's tutor settings.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = 'tutor_settings'
down_revision: Union[str, None] = 'guest_links'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('courses', sa.Column('tutor_config', sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column('courses', 'tutor_config')
