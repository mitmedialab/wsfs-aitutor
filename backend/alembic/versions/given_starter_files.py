"""given_starter_files: which files of an activity's own files each person's work has been given

Revision ID: given_starter_files
Revises: course_activities
Create Date: 2026-12-18 09:00:00.000000

Starter files are now files in the activity's own files (`/activity`), named
in its `settings.json`, and this records which of them each workspace has
been given, keyed by the file's entry there (`routes/workspace/starter_files.py`).
It starts empty: an activity's old starter files (`starter_files`) move into
its files, and their `starter_file_placements` into this table, the first
time its settings file is written (`routes/settings_files.ensure`), which
needs the files service and somebody to write as, so no migration can do it.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = 'given_starter_files'
down_revision: Union[str, None] = 'course_activities'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('given_starter_files',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('source_entry_id', sa.Uuid(), nullable=False),
    sa.Column('workspace_id', sa.Uuid(), nullable=False),
    sa.ForeignKeyConstraint(['source_entry_id'], ['wsfs_entries.id'], name=op.f('given_starter_files_source_entry_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], name=op.f('given_starter_files_workspace_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('given_starter_files_pkey')),
    sa.UniqueConstraint('workspace_id', 'source_entry_id', name=op.f('given_starter_files_workspace_id_key'))
    )
    op.create_index(op.f('ix_given_starter_files_id'), 'given_starter_files', ['id'], unique=False)
    op.create_index(op.f('ix_given_starter_files_source_entry_id'), 'given_starter_files', ['source_entry_id'], unique=False)
    op.create_index(op.f('ix_given_starter_files_workspace_id'), 'given_starter_files', ['workspace_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_given_starter_files_workspace_id'), table_name='given_starter_files')
    op.drop_index(op.f('ix_given_starter_files_source_entry_id'), table_name='given_starter_files')
    op.drop_index(op.f('ix_given_starter_files_id'), table_name='given_starter_files')
    op.drop_table('given_starter_files')
