"""guest links: somebody without an account may be let into one workspace

Revision ID: guest_links
Revises: workspace_kinds
Create Date: 2026-12-17 14:00:00.000000

Three columns, each with a default that leaves every existing row as it was:

- `users.guest`: an account made by opening a guest link (false for all so far);
- `workspaces.guest_link_hash`: the SHA-256 of a workspace's live guest link's
  secret, unique, null for none;
- `workspace_subscriptions.by_guest_link`: a subscription made by opening one
  (false for all so far).

Whether an activity allows guest links is `guest_links` in its
`workspace_config` JSON, which needs no column: settings stored before it read
back with its default, off.

Downgrading drops the columns, and with them every guest link; guests' accounts
and subscriptions stay, as ordinary ones that reach nothing without an
enrolment.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'guest_links'
down_revision: Union[str, None] = 'workspace_kinds'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('guest', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('workspaces', sa.Column('guest_link_hash', sqlmodel.sql.sqltypes.AutoString(), nullable=True))
    op.create_unique_constraint(op.f('workspaces_guest_link_hash_key'), 'workspaces', ['guest_link_hash'])
    op.add_column(
        'workspace_subscriptions',
        sa.Column('by_guest_link', sa.Boolean(), server_default='false', nullable=False),
    )


def downgrade() -> None:
    op.drop_column('workspace_subscriptions', 'by_guest_link')
    op.drop_constraint(op.f('workspaces_guest_link_hash_key'), 'workspaces', type_='unique')
    op.drop_column('workspaces', 'guest_link_hash')
    op.drop_column('users', 'guest')
