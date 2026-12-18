"""one work and activity name: one work per person per activity, and one activity of a name per course

Revision ID: one_work_and_activity_name
Revises: starter_file_metadata
Create Date: 2026-12-18 12:00:00.000000

Two rules the app kept, which the database now holds every row to:

- `ix_workspaces_one_work`: a person has one `work` workspace in an activity
  at most, as each other kind already had one per scope
  (`ix_workspaces_one_course` and the rest).
- `course_activities_course_id_name_key`: no two activities in a course have
  the same name, compared exactly as written, as the admin routes and the
  settings file compare them.

A database that already breaks either fails this upgrade, saying which rows.
Nothing in production does; a development database that does is fixed by
hand, by deleting a work workspace or renaming an activity.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = 'one_work_and_activity_name'
down_revision: Union[str, None] = 'starter_file_metadata'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_index(
        'ix_workspaces_one_work', 'workspaces', ['activity_id', 'user_id'], unique=True,
        postgresql_where=sa.text("kind = 'work'"),
    )
    op.create_unique_constraint(
        'course_activities_course_id_name_key', 'course_activities', ['course_id', 'name']
    )


def downgrade() -> None:
    op.drop_constraint('course_activities_course_id_name_key', 'course_activities', type_='unique')
    op.drop_index('ix_workspaces_one_work', table_name='workspaces', postgresql_where=sa.text("kind = 'work'"))
