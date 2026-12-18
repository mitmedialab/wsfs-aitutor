"""course activities: a course event is an activity, and has no description

Revision ID: course_activities
Revises: tutor_settings
Create Date: 2026-12-18 09:00:00.000000

What the code called a course event, and people call an activity, is
`CourseActivity` now. Its tables, their `course_event_id` columns (now
`activity_id`), and every index and constraint named after either are renamed
in place, so no row moves:

    course_events                    -> course_activities
    cours_event_associations         -> activity_associations
    course_event_role_access_blocks  -> activity_role_access_blocks
    course_event_slugs               -> activity_slugs
    course_event_user_access_blocks  -> activity_user_access_blocks

`workspaces_scope_check` and `ix_workspaces_one_activity` keep their names;
Postgres renames the column inside them.

An activity's description is dropped: the tutor's instructions for an
activity are its `/activity/TUTOR.md`. Downgrading renames everything back
and gives every activity an empty description.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'course_activities'
down_revision: Union[str, None] = 'tutor_settings'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLES = {
    'course_events': 'course_activities',
    'cours_event_associations': 'activity_associations',
    'course_event_role_access_blocks': 'activity_role_access_blocks',
    'course_event_slugs': 'activity_slugs',
    'course_event_user_access_blocks': 'activity_user_access_blocks',
}
"""Old name to new."""

COLUMNS = [
    ('activity_associations', 'course_event_id', 'activity_id'),
    ('activity_associations', 'supporting_course_event_id', 'supporting_activity_id'),
    ('activity_role_access_blocks', 'course_event_id', 'activity_id'),
    ('activity_slugs', 'course_event_id', 'activity_id'),
    ('activity_user_access_blocks', 'course_event_id', 'activity_id'),
    ('starter_files', 'course_event_id', 'activity_id'),
    ('workspaces', 'course_event_id', 'activity_id'),
]
"""(table, as renamed; old column; new column)."""

INDEXES = {
    'ix_course_events_course_id': 'ix_course_activities_course_id',
    'ix_course_events_id': 'ix_course_activities_id',
    'ix_course_events_released_at': 'ix_course_activities_released_at',
    'ix_course_events_timestamp': 'ix_course_activities_timestamp',
    'ix_cours_event_associations_course_event_id': 'ix_activity_associations_activity_id',
    'ix_cours_event_associations_id': 'ix_activity_associations_id',
    'ix_cours_event_associations_supporting_course_event_id': 'ix_activity_associations_supporting_activity_id',
    'ix_course_event_role_access_blocks_course_event_id': 'ix_activity_role_access_blocks_activity_id',
    'ix_course_event_role_access_blocks_id': 'ix_activity_role_access_blocks_id',
    'ix_course_event_slugs_course_event_id': 'ix_activity_slugs_activity_id',
    'ix_course_event_slugs_id': 'ix_activity_slugs_id',
    'ix_course_event_slugs_slug': 'ix_activity_slugs_slug',
    'ix_course_event_user_access_blocks_course_event_id': 'ix_activity_user_access_blocks_activity_id',
    'ix_course_event_user_access_blocks_id': 'ix_activity_user_access_blocks_id',
    'ix_course_event_user_access_blocks_user_id': 'ix_activity_user_access_blocks_user_id',
    'ix_starter_files_course_event_id': 'ix_starter_files_activity_id',
    'ix_workspaces_course_event_id': 'ix_workspaces_activity_id',
}
"""Old name to new. A primary key's index is renamed with its constraint."""

CONSTRAINTS = [
    ('course_activities', 'course_events_pkey', 'course_activities_pkey'),
    ('course_activities', 'course_events_course_id_fkey', 'course_activities_course_id_fkey'),
    ('activity_associations', 'cours_event_associations_pkey', 'activity_associations_pkey'),
    ('activity_associations', 'cours_event_associations_course_event_id_fkey', 'activity_associations_activity_id_fkey'),
    (
        'activity_associations',
        'cours_event_associations_supporting_course_event_id_fkey',
        'activity_associations_supporting_activity_id_fkey',
    ),
    ('activity_role_access_blocks', 'course_event_role_access_blocks_pkey', 'activity_role_access_blocks_pkey'),
    (
        'activity_role_access_blocks',
        'course_event_role_access_blocks_course_event_id_fkey',
        'activity_role_access_blocks_activity_id_fkey',
    ),
    ('activity_slugs', 'course_event_slugs_pkey', 'activity_slugs_pkey'),
    ('activity_slugs', 'course_event_slugs_course_event_id_fkey', 'activity_slugs_activity_id_fkey'),
    ('activity_user_access_blocks', 'course_event_user_access_blocks_pkey', 'activity_user_access_blocks_pkey'),
    (
        'activity_user_access_blocks',
        'course_event_user_access_blocks_course_event_id_fkey',
        'activity_user_access_blocks_activity_id_fkey',
    ),
    (
        'activity_user_access_blocks',
        'course_event_user_access_blocks_user_id_fkey',
        'activity_user_access_blocks_user_id_fkey',
    ),
    ('starter_files', 'starter_files_course_event_id_fkey', 'starter_files_activity_id_fkey'),
    ('workspaces', 'workspaces_course_event_id_fkey', 'workspaces_activity_id_fkey'),
]
"""(table, as renamed; old constraint; new constraint)."""


def upgrade() -> None:
    op.drop_column('course_events', 'description')
    for old, new in TABLES.items():
        op.rename_table(old, new)
    for table, old, new in COLUMNS:
        op.alter_column(table, old, new_column_name=new)
    for old, new in INDEXES.items():
        op.execute(f'ALTER INDEX {old} RENAME TO {new}')
    for table, old, new in CONSTRAINTS:
        op.execute(f'ALTER TABLE {table} RENAME CONSTRAINT {old} TO {new}')


def downgrade() -> None:
    for table, old, new in CONSTRAINTS:
        op.execute(f'ALTER TABLE {table} RENAME CONSTRAINT {new} TO {old}')
    for old, new in INDEXES.items():
        op.execute(f'ALTER INDEX {new} RENAME TO {old}')
    for table, old, new in COLUMNS:
        op.alter_column(table, new, new_column_name=old)
    for old, new in TABLES.items():
        op.rename_table(new, old)
    op.add_column(
        'course_events',
        sa.Column('description', sqlmodel.sql.sqltypes.AutoString(), server_default='', nullable=False),
    )
    op.alter_column('course_events', 'description', server_default=None)
