"""0007_rooms_have_copies: this host's own copy of each room's document

Adds `wsfs_room_copies`, empty. What a collaboration service loses in a
restart is put back from it (`wsfs.models.RoomCopy`, `wsfs.keeper`).

No existing row is read or changed. A room made before this has no copy until
its file is next opened or written; until then a room the service loses is
made again from the file, as it was before.

Revision ID: 0007_rooms_have_copies
Revises: 0006_sign_ins_are_forgotten
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = '0007_rooms_have_copies'
down_revision: Union[str, None] = '0006_sign_ins_are_forgotten'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # The foreign keys lock both tables they point at against writes, for as
    # long as it takes to add them to an empty table. Fail rather than have
    # every save queue behind this waiting its turn.
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.create_table('wsfs_room_copies',
    sa.Column('room_id', sa.Uuid(), nullable=False),
    sa.Column('version', sa.Uuid(), nullable=False),
    sa.Column('document', sa.LargeBinary(), nullable=False),
    sa.ForeignKeyConstraint(['room_id'], ['wsfs_rooms.id'], name=op.f('wsfs_room_copies_room_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['version'], ['wsfs_text_content.id'], name=op.f('wsfs_room_copies_version_fkey')),
    sa.PrimaryKeyConstraint('room_id', name=op.f('wsfs_room_copies_pkey'))
    )
    op.create_index(op.f('ix_wsfs_room_copies_version'), 'wsfs_room_copies', ['version'], unique=False)


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.drop_index(op.f('ix_wsfs_room_copies_version'), table_name='wsfs_room_copies')
    op.drop_table('wsfs_room_copies')
