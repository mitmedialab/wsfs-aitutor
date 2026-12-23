"""0009_rooms_have_other_names: a room Y-Sweet can't read any more goes on under another name

Adds `other_name` to `wsfs_rooms`: what the collaboration service knows a room
by, where that isn't its file's id. Nullable with no default, so no row is
rewritten, and null for every room there is: each is still in the service under
its file's id.

Downgraded, such a room is looked for under its file's id again, where the
service still can't read it. Its text is in the file and in `wsfs_room_copies`.

Revision ID: 0009_rooms_have_other_names
Revises: 0008_work_is_not_deleted
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0009_rooms_have_other_names'
down_revision: Union[str, Sequence[str], None] = '0008_work_is_not_deleted'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column('wsfs_rooms', sa.Column('other_name', sa.String(), nullable=True))


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_column('wsfs_rooms', 'other_name')
