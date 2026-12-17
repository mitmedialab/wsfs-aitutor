"""workspace kinds: a workspace may belong to a course, an activity, or a tutor

Revision ID: workspace_kinds
Revises: starter_file_placements
Create Date: 2026-12-17 10:00:00.000000

Every workspace so far was one person's work in one activity. Now a workspace
is a file system that belongs to something, and `kind` says what: `work` (all
the rows there are), `course`, `activity`, `tutor` or `memory` (see
`WorkspaceKind`). `course_event_id` and `user_id` may now be null, two scope
columns join them, and `workspaces_scope_check` holds each kind to its own.
Existing rows are `work` with both columns set, so they pass as they are.

Downgrading deletes every workspace that isn't `work`, and with it its files.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'workspace_kinds'
down_revision: Union[str, None] = 'starter_file_placements'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

SCOPE = (
    "(kind = 'work' AND course_id IS NULL AND course_event_id IS NOT NULL AND for_workspace_id IS NULL AND user_id IS NOT NULL) OR "
    "(kind = 'course' AND course_id IS NOT NULL AND course_event_id IS NULL AND for_workspace_id IS NULL AND user_id IS NULL) OR "
    "(kind = 'activity' AND course_id IS NULL AND course_event_id IS NOT NULL AND for_workspace_id IS NULL AND user_id IS NULL) OR "
    "(kind = 'tutor' AND course_id IS NULL AND course_event_id IS NULL AND for_workspace_id IS NOT NULL AND user_id IS NOT NULL) OR "
    "(kind = 'memory' AND course_id IS NOT NULL AND course_event_id IS NULL AND for_workspace_id IS NULL AND user_id IS NOT NULL)"
)
"""`SCOPES` in `database/models/workspace.py`, as it stood at this revision."""

ONE_PER = {
    'course': ['course_id'],
    'activity': ['course_event_id'],
    'tutor': ['for_workspace_id', 'user_id'],
    'memory': ['course_id', 'user_id'],
}


def upgrade() -> None:
    op.add_column('workspaces', sa.Column('kind', sqlmodel.sql.sqltypes.AutoString(), server_default='work', nullable=False))
    op.add_column('workspaces', sa.Column('course_id', sa.Uuid(), nullable=True))
    op.add_column('workspaces', sa.Column('for_workspace_id', sa.Uuid(), nullable=True))
    op.create_foreign_key(op.f('workspaces_course_id_fkey'), 'workspaces', 'courses', ['course_id'], ['id'], ondelete='CASCADE')
    op.create_foreign_key(op.f('workspaces_for_workspace_id_fkey'), 'workspaces', 'workspaces', ['for_workspace_id'], ['id'], ondelete='CASCADE')
    op.create_index(op.f('ix_workspaces_course_id'), 'workspaces', ['course_id'], unique=False)
    op.create_index(op.f('ix_workspaces_for_workspace_id'), 'workspaces', ['for_workspace_id'], unique=False)
    op.alter_column('workspaces', 'course_event_id', existing_type=sa.Uuid(), nullable=True)
    op.alter_column('workspaces', 'user_id', existing_type=sa.Uuid(), nullable=True)
    op.create_check_constraint(op.f('workspaces_scope_check'), 'workspaces', SCOPE)
    for kind, columns in ONE_PER.items():
        op.create_index(
            f'ix_workspaces_one_{kind}', 'workspaces', columns, unique=True,
            postgresql_where=sa.text(f"kind = '{kind}'"),
        )


def downgrade() -> None:
    op.execute("DELETE FROM workspaces WHERE kind <> 'work'")
    for kind in ONE_PER:
        op.drop_index(f'ix_workspaces_one_{kind}', table_name='workspaces', postgresql_where=sa.text(f"kind = '{kind}'"))
    op.drop_constraint(op.f('workspaces_scope_check'), 'workspaces', type_='check')
    op.alter_column('workspaces', 'user_id', existing_type=sa.Uuid(), nullable=False)
    op.alter_column('workspaces', 'course_event_id', existing_type=sa.Uuid(), nullable=False)
    op.drop_index(op.f('ix_workspaces_for_workspace_id'), table_name='workspaces')
    op.drop_index(op.f('ix_workspaces_course_id'), table_name='workspaces')
    op.drop_constraint(op.f('workspaces_for_workspace_id_fkey'), 'workspaces', type_='foreignkey')
    op.drop_constraint(op.f('workspaces_course_id_fkey'), 'workspaces', type_='foreignkey')
    op.drop_column('workspaces', 'for_workspace_id')
    op.drop_column('workspaces', 'course_id')
    op.drop_column('workspaces', 'kind')
