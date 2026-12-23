"""0006_sign_ins_are_forgotten: a sign-in nobody finished is forgotten after a day

`after_auth_redirects` holds where a sign-in should land, from the click until
the provider sends the browser back. Nothing said when a row was made, so
those of sign-ins that were given up stayed for good; and until this release a
finished one's stayed too, its DELETE never being committed.

Every row there is gets this moment as its time, so it goes a day from now
with the next sign-in that begins. A sign-in in progress while this is
deployed is not disturbed. The time has a default in the database, and code
from before this revision can go on adding rows without one.

Adding a column with a default that is the same for every row rewrites
nothing: the lock is held for a moment.

Revision ID: 0006_sign_ins_are_forgotten
Revises: 0005_answers_kept_as_given
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0006_sign_ins_are_forgotten'
down_revision: Union[str, Sequence[str], None] = '0005_answers_kept_as_given'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column(
        'after_auth_redirects',
        sa.Column('created_at', sa.TIMESTAMP(timezone=True), server_default=sa.text('now()'), nullable=False),
    )


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_column('after_auth_redirects', 'created_at')
