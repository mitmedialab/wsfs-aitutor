"""course roles: a role per enrollment, and a platform-admin flag per user

Revision ID: course_roles
Revises: baseline
Create Date: 2026-12-15 15:00:00.000000

`users.role` held one role for the whole platform. Now `student`,
`assistant` and `instructor` belong to an enrollment, and the only thing a
user is everywhere is a platform admin, or not. An `admin` keeps that as
`platform_admin`; every enrollment starts as `student`.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# Add SQLModel support
import sqlmodel
import sqlmodel.sql.sqltypes


# revision identifiers, used by Alembic.
revision: str = 'course_roles'
down_revision: Union[str, None] = 'baseline'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('platform_admin', sa.Boolean(), server_default='false', nullable=False))
    op.execute("UPDATE users SET platform_admin = true WHERE role = 'admin'")
    op.drop_column('users', 'role')
    op.add_column('course_enrollments', sa.Column('role', sqlmodel.sql.sqltypes.AutoString(), server_default='student', nullable=False))
    op.create_check_constraint(
        op.f('course_enrollments_role_check'),
        'course_enrollments',
        "role IN ('student', 'assistant', 'instructor')",
    )


def downgrade() -> None:
    op.drop_constraint(op.f('course_enrollments_role_check'), 'course_enrollments', type_='check')
    op.drop_column('course_enrollments', 'role')
    op.add_column('users', sa.Column('role', sqlmodel.sql.sqltypes.AutoString(), server_default='student', nullable=False))
    op.execute("UPDATE users SET role = 'admin' WHERE platform_admin")
    op.alter_column('users', 'role', server_default=None)
    op.drop_column('users', 'platform_admin')
