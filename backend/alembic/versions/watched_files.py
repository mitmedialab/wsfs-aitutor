"""watched_files: where each file the app acts on stands

Revision ID: watched_files
Revises: tutor_settings
Create Date: 2026-12-18 02:00:00.000000

One table, `wsfs_watched_files`: for each file the app acts on when it is
written (`wsfs/watch.py`), the version last checked, the version in effect,
and what was wrong with the first. Derived: a fresh table is filled by the
check at start, so the upgrade writes no rows and the downgrade loses nothing
a check can't make again.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'watched_files'
down_revision: Union[str, None] = 'tutor_settings'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('wsfs_watched_files',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('workspace_id', sa.Uuid(), nullable=False),
    sa.Column('name', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('looked_at', sa.Uuid(), nullable=True),
    sa.Column('in_effect', sa.Uuid(), nullable=True),
    sa.Column('in_effect_since', sa.TIMESTAMP(timezone=True), nullable=True),
    sa.Column('problems', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
    sa.Column('checked', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], name=op.f('wsfs_watched_files_workspace_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_watched_files_pkey')),
    sa.UniqueConstraint('workspace_id', 'name', name=op.f('wsfs_watched_files_workspace_id_key'))
    )
    op.create_index(op.f('ix_wsfs_watched_files_id'), 'wsfs_watched_files', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_watched_files_workspace_id'), 'wsfs_watched_files', ['workspace_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_wsfs_watched_files_workspace_id'), table_name='wsfs_watched_files')
    op.drop_index(op.f('ix_wsfs_watched_files_id'), table_name='wsfs_watched_files')
    op.drop_table('wsfs_watched_files')
