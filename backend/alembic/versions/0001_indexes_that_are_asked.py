"""0001_indexes_that_are_asked: every index is one that something asks, and the text cache is packed with lz4

No row is read into, moved or rewritten by this, and nothing a query returns
changes.

- `wsfs_text_content` and `wsfs_executions` are asked for a range of days by
  `cli/health.sh`, and a BRIN index answers that in a few pages. Their b-trees
  on `timestamp` go. Besides their size, they were a trap: asked for one
  file's newest saves, or one workspace's newest runs, by time, Postgres
  walked them through everybody's.
- The other indexes dropped here are ones no query reads. On `user_id`,
  nothing asks what one person did everywhere (the tutor's limits do, of
  questions and answers, whose indexes stay). They would help only the
  deletion of a user, which nothing in the app does, and which looks through
  each table once without them. Those that deleting a WORKSPACE needs, once for
  each file, save or run in it, all stay.
- `wsfs_text_cache.content` is compressed with lz4 from now on: each row the
  next time its file is saved, until which it stays as it is and reads as it
  did. The models cannot say this and `alembic check` cannot see it, so a
  revision that makes this column or its table again must say it again.

Every index is made or dropped CONCURRENTLY, outside a transaction, so nobody's
save waits. Each waits for the transactions that were open before it, five
seconds at most: run beside a backup, it fails, and is safe to run again.

Revision ID: 0001_indexes_that_are_asked
Revises: initial
Create Date: 2026-12-23

"""
from typing import Any, Sequence, Union

from alembic import op


revision: str = '0001_indexes_that_are_asked'
down_revision: Union[str, Sequence[str], None] = 'initial'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


BY_DAY = ('wsfs_text_content', 'wsfs_executions')
"""The tables whose b-tree on `timestamp` a BRIN index replaces."""

UNREAD = {
    'wsfs_text_content': ('user_id',),
    'wsfs_executions': ('user_id',),
    'wsfs_names': ('timestamp', 'user_id'),
    'wsfs_parentage': ('timestamp', 'user_id'),
    'wsfs_deletions': ('timestamp', 'user_id'),
    'wsfs_blob_content': ('timestamp', 'user_id'),
    'wsfs_snapshots': ('timestamp', 'user_id'),
    'wsfs_loose_blobs': ('timestamp', 'user_id'),
    'wsfs_cloned_entries': ('source_content_version', 'timestamp', 'user_id'),
    'wsfs_stream_tokens': ('user_id',),
    'wsfs_refused_names': ('cleared', 'reason', 'user_id'),
    'wsfs_refused_parentage': ('cleared', 'reason', 'user_id'),
    'wsfs_refused_deletions': ('cleared', 'reason', 'user_id'),
    'wsfs_refused_text_content': ('cleared', 'reason', 'user_id'),
    'wsfs_refused_blob_content': ('cleared', 'reason', 'user_id'),
    'wsfs_unknown_entries': ('cleared', 'reason', 'user_id'),
    'wsfs_taken_ids': ('cleared', 'reason', 'user_id'),
    'wsfs_refused_text_cache': ('user_id',),
    'wsfs_chat_questions': ('snapshot',),
    'wsfs_chat_choices': ('timestamp',),
    'wsfs_chat_timings': ('timestamp',),
    'wsfs_chat_prefills': ('timestamp',),
}


def _drop(name: str, table: str) -> None:
    op.drop_index(name, table_name=table, if_exists=True, postgresql_concurrently=True)


def _create(name: str, table: str, column: str, **how: Any) -> None:
    # Dropped first: a CONCURRENTLY that was interrupted leaves an index of
    # this name that is never used, and would be taken for the finished one.
    _drop(name, table)
    op.create_index(name, table, [column], unique=False, postgresql_concurrently=True, **how)


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.execute('ALTER TABLE wsfs_text_cache ALTER COLUMN content SET COMPRESSION lz4')
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '5s'")
        for table in BY_DAY:
            _create(
                f'ix_{table}_timestamp_brin', table, 'timestamp',
                postgresql_using='brin', postgresql_with={'pages_per_range': 32, 'autosummarize': 'on'},
            )
            _drop(f'ix_{table}_timestamp', table)
        for table, columns in UNREAD.items():
            for column in columns:
                _drop(f'ix_{table}_{column}', table)
        op.execute('RESET lock_timeout')


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.execute('ALTER TABLE wsfs_text_cache ALTER COLUMN content SET COMPRESSION DEFAULT')
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '5s'")
        for table, columns in UNREAD.items():
            for column in columns:
                _create(f'ix_{table}_{column}', table, column)
        for table in BY_DAY:
            _create(f'ix_{table}_timestamp', table, 'timestamp')
            _drop(f'ix_{table}_timestamp_brin', table)
        op.execute('RESET lock_timeout')
