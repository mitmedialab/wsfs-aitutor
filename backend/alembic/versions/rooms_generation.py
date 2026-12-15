"""rooms_generation: which generation of rooms browsers may keep copies of

Revision ID: rooms_generation
Revises: course_roles
Create Date: 2026-12-15 21:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'rooms_generation'
down_revision: Union[str, None] = 'course_roles'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('wsfs_rooms_generation',
    sa.Column('id', sa.Integer(), nullable=False),
    sa.Column('generation', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('service', sqlmodel.sql.sqltypes.AutoString(), nullable=True),
    sa.CheckConstraint('id = 1', name=op.f('wsfs_rooms_generation_one_generation_check')),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_rooms_generation_pkey'))
    )
    # The first generation is empty: its copies, in browsers, keep the names
    # they always had, so the rooms a database already has stay good. Its
    # service is claimed by the next start.
    op.execute("INSERT INTO wsfs_rooms_generation (id, generation) VALUES (1, '')")


def downgrade() -> None:
    op.drop_table('wsfs_rooms_generation')
