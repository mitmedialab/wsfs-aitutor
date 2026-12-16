"""starter_file_placements: which starter files each workspace has been given

Revision ID: starter_file_placements
Revises: wsfs_texts
Create Date: 2026-12-16 22:30:00.000000

The server now places starter files, once per workspace each, and records it
here (see `routes/workspace/starter_files.py`). Until now the browser placed
every starter file on every open, so this starts empty: on each workspace's
next open its owner is offered every starter file once more, which adds back
only what the browser would have added back that day, and from then on
nothing comes back.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = 'starter_file_placements'
down_revision: Union[str, None] = 'wsfs_texts'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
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


def downgrade() -> None:
    op.drop_index(op.f('ix_starter_file_placements_workspace_id'), table_name='starter_file_placements')
    op.drop_index(op.f('ix_starter_file_placements_starter_file_id'), table_name='starter_file_placements')
    op.drop_index(op.f('ix_starter_file_placements_id'), table_name='starter_file_placements')
    op.drop_table('starter_file_placements')
