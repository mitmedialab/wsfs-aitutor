"""a file that people type in has its Yjs document, stored as bytes

`wsfs_documents` holds each one as the documents' host last stored it, and
`wsfs_document_updates` what browsers brought with their saves that the host has
not said it has. They replace the copy of each room, the version each room stood
at, the rooms that this backend kept itself (`COLLABORATION=none`), and the
generation of the rooms: a document is named for the version it began at, and its
room goes by that. No page keeps typing as a draft until its room opens, so none
says that a draft got out (`cleared`). A version that a program wrote may be
followed by the same with what people had typed meanwhile (`merges`).

The tables of rooms go at once and with no copy of them, which rules 5 and 7 of
MIGRATIONS.md forbid once anything is deployed: nothing is yet. The text of each
file is in its versions, and the documents begin with that as files are opened.

Going back leaves the rooms where they are and says they are of a new
generation, so that no browser merges what it kept of the ones before.

Revision ID: 0001_documents
Revises: initial
Create Date: 2026-12-27

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel.sql.sqltypes


# revision identifiers, used by Alembic.
revision: str = '0001_documents'
down_revision: Union[str, Sequence[str], None] = 'initial'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_REFUSED = (
    'wsfs_refused_blob_content', 'wsfs_refused_deletions', 'wsfs_refused_names', 'wsfs_refused_parentage',
    'wsfs_refused_text_content', 'wsfs_taken_ids', 'wsfs_unknown_entries',
)


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.add_column('wsfs_text_content', sa.Column('merges', sa.Uuid(), nullable=True))
    op.create_table('wsfs_documents',
    sa.Column('entry_id', sa.Uuid(), nullable=False),
    sa.Column('name', sa.Uuid(), nullable=False),
    sa.Column('state', sa.LargeBinary(), nullable=True),
    sa.Column('revision', sa.BigInteger(), nullable=False),
    sa.ForeignKeyConstraint(['entry_id'], ['wsfs_entries.id'], name=op.f('wsfs_documents_entry_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('entry_id', name=op.f('wsfs_documents_pkey'))
    )
    op.create_table('wsfs_document_updates',
    sa.Column('created', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.Column('id', sa.BigInteger(), nullable=False),
    sa.Column('entry_id', sa.Uuid(), nullable=False),
    sa.Column('name', sa.Uuid(), nullable=False),
    sa.Column('update', sa.LargeBinary(), nullable=False),
    sa.Column('user_id', sa.Uuid(), nullable=False),
    sa.ForeignKeyConstraint(['entry_id'], ['wsfs_entries.id'], name=op.f('wsfs_document_updates_entry_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('wsfs_document_updates_user_id_fkey'), ondelete='RESTRICT'),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_document_updates_pkey'))
    )
    op.create_index('ix_wsfs_document_updates_whose', 'wsfs_document_updates', ['entry_id', 'id'], unique=False)
    for table in _REFUSED:
        op.drop_column(table, 'cleared')
    op.drop_table('wsfs_local_rooms')
    op.drop_table('wsfs_room_copies')
    op.drop_table('wsfs_rooms')
    op.drop_table('wsfs_rooms_generation')


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.create_table('wsfs_rooms_generation',
    sa.Column('id', sa.Integer(), nullable=False),
    sa.Column('generation', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('service', sqlmodel.sql.sqltypes.AutoString(), nullable=True),
    sa.CheckConstraint('id = 1', name=op.f('wsfs_rooms_generation_one_generation_check')),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_rooms_generation_pkey'))
    )
    op.execute("INSERT INTO wsfs_rooms_generation (id, generation) VALUES (1, gen_random_uuid()::text)")
    op.create_table('wsfs_rooms',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('entry_id', sa.Uuid(), nullable=False),
    sa.Column('base', sa.Uuid(), nullable=True),
    sa.Column('other_name', sqlmodel.sql.sqltypes.AutoString(), nullable=True),
    sa.ForeignKeyConstraint(['base'], ['wsfs_text_content.id'], name=op.f('wsfs_rooms_base_fkey')),
    sa.ForeignKeyConstraint(['entry_id'], ['wsfs_entries.id'], name=op.f('wsfs_rooms_entry_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('wsfs_rooms_pkey')),
    sa.UniqueConstraint('entry_id', name=op.f('wsfs_rooms_entry_id_key'))
    )
    op.create_index(op.f('ix_wsfs_rooms_base'), 'wsfs_rooms', ['base'], unique=False)
    op.create_table('wsfs_room_copies',
    sa.Column('room_id', sa.Uuid(), nullable=False),
    sa.Column('version', sa.Uuid(), nullable=False),
    sa.Column('document', sa.LargeBinary(), nullable=False),
    sa.ForeignKeyConstraint(['room_id'], ['wsfs_rooms.id'], name=op.f('wsfs_room_copies_room_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['version'], ['wsfs_text_content.id'], name=op.f('wsfs_room_copies_version_fkey')),
    sa.PrimaryKeyConstraint('room_id', name=op.f('wsfs_room_copies_pkey'))
    )
    op.create_index(op.f('ix_wsfs_room_copies_version'), 'wsfs_room_copies', ['version'], unique=False)
    op.create_table('wsfs_local_rooms',
    sa.Column('room', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('document', sa.LargeBinary(), nullable=False),
    sa.PrimaryKeyConstraint('room', name=op.f('wsfs_local_rooms_pkey'))
    )
    for table in _REFUSED:
        op.add_column(table, sa.Column('cleared', sa.Boolean(), nullable=False, server_default=sa.false()))
        op.alter_column(table, 'cleared', server_default=None)
    op.drop_table('wsfs_document_updates')
    op.drop_table('wsfs_documents')
    op.drop_column('wsfs_text_content', 'merges')
