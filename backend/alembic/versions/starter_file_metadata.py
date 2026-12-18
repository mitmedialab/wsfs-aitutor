"""starter_file_metadata: the old starter file tables go, and each starter file is an object

Revision ID: starter_file_metadata
Revises: given_starter_files
Create Date: 2026-12-18 18:00:00.000000

Starter files are files in an activity's own files (`/activity`), named in
its `settings.json`, and what is shown above one is a markdown file there
too (`metadata`). The tables of the design before go: `starter_files` (a
file's text, per activity), `starter_file_meta_data` (text shown above it)
and `starter_file_placements` (which workspace was given which). Their rows
go with them.

Each activity's `workspace_config.starter_files` was a list of paths, and is
now a list of objects: `"/activity/main.py"` becomes `{"path":
"/activity/main.py"}`. Its downgrade makes each a path again, dropping its
`metadata`, and makes the three tables again, empty.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'starter_file_metadata'
down_revision: Union[str, None] = 'given_starter_files'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _starter_files_each(made_of: str) -> None:
    """Every activity's `starter_files`, each entry `e` remade as
    `made_of`, in order."""
    op.execute(
        f"""
        UPDATE course_activities
        SET workspace_config = jsonb_set(
            workspace_config::jsonb,
            '{{starter_files}}',
            COALESCE(
                (
                    SELECT jsonb_agg({made_of} ORDER BY place)
                    FROM jsonb_array_elements(workspace_config::jsonb -> 'starter_files')
                        WITH ORDINALITY AS entries(e, place)
                ),
                '[]'::jsonb
            )
        )::json
        WHERE json_typeof(workspace_config) = 'object'
          AND json_typeof(workspace_config -> 'starter_files') = 'array'
        """
    )


def upgrade() -> None:
    _starter_files_each(
        "CASE WHEN jsonb_typeof(e) = 'string' THEN jsonb_build_object('path', e) ELSE e END"
    )
    op.drop_index(op.f('ix_starter_file_placements_workspace_id'), table_name='starter_file_placements')
    op.drop_index(op.f('ix_starter_file_placements_starter_file_id'), table_name='starter_file_placements')
    op.drop_index(op.f('ix_starter_file_placements_id'), table_name='starter_file_placements')
    op.drop_table('starter_file_placements')
    op.drop_index(op.f('ix_starter_file_meta_data_starter_file_id'), table_name='starter_file_meta_data')
    op.drop_index(op.f('ix_starter_file_meta_data_id'), table_name='starter_file_meta_data')
    op.drop_table('starter_file_meta_data')
    op.drop_index(op.f('ix_starter_files_activity_id'), table_name='starter_files')
    op.drop_index(op.f('ix_starter_files_id'), table_name='starter_files')
    op.drop_table('starter_files')


def downgrade() -> None:
    op.create_table('starter_files',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('activity_id', sa.Uuid(), nullable=False),
    sa.Column('path', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('content', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.ForeignKeyConstraint(['activity_id'], ['course_activities.id'], name=op.f('starter_files_activity_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('starter_files_pkey'))
    )
    op.create_index(op.f('ix_starter_files_activity_id'), 'starter_files', ['activity_id'], unique=False)
    op.create_index(op.f('ix_starter_files_id'), 'starter_files', ['id'], unique=False)
    op.create_table('starter_file_meta_data',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('starter_file_id', sa.Uuid(), nullable=False),
    sa.Column('content', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.ForeignKeyConstraint(['starter_file_id'], ['starter_files.id'], name=op.f('starter_file_meta_data_starter_file_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('starter_file_meta_data_pkey'))
    )
    op.create_index(op.f('ix_starter_file_meta_data_id'), 'starter_file_meta_data', ['id'], unique=False)
    op.create_index(op.f('ix_starter_file_meta_data_starter_file_id'), 'starter_file_meta_data', ['starter_file_id'], unique=False)
    op.create_table('starter_file_placements',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('starter_file_id', sa.Uuid(), nullable=False),
    sa.Column('workspace_id', sa.Uuid(), nullable=False),
    sa.ForeignKeyConstraint(['starter_file_id'], ['starter_files.id'], name=op.f('starter_file_placements_starter_file_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], name=op.f('starter_file_placements_workspace_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('starter_file_placements_pkey')),
    sa.UniqueConstraint('workspace_id', 'starter_file_id', name=op.f('starter_file_placements_workspace_id_key'))
    )
    op.create_index(op.f('ix_starter_file_placements_id'), 'starter_file_placements', ['id'], unique=False)
    op.create_index(op.f('ix_starter_file_placements_starter_file_id'), 'starter_file_placements', ['starter_file_id'], unique=False)
    op.create_index(op.f('ix_starter_file_placements_workspace_id'), 'starter_file_placements', ['workspace_id'], unique=False)
    _starter_files_each("CASE WHEN jsonb_typeof(e) = 'object' THEN e -> 'path' ELSE e END")
