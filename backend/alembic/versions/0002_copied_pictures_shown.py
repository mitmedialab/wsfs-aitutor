"""0002_copied_pictures_shown: a picture in a file the server copied can be read where it was copied to

A whiteboard's pictures and a notebook's figures are not in the file: it names
them by digest, and `wsfs_loose_blobs` says which workspaces may read them. The
server used to copy a file and not those rows, so a starter whiteboard's
picture was broken for every student given it, and so were the pictures in a
copied activity. It brings them now (`wsfs/clone.py`, `carry_loose_blobs`). This
adds the rows for the copies made before.

Rows are only added, and only where all of this is on record: the server made
the copy (`wsfs_cloned_entries`, `given_starter_files`); the text the file was
created with names the digest; and the workspace it was copied from holds those
bytes. Which of a student's files came from a starter file is not on record, so
there the starter file must have named the digest too, at some time: a digest
somebody wrote into a file of their own gains them no more than the pictures of
the starter files they were given.

A file is looked at as it was created, not as it is now: whatever was put in it
since has rows of its own, and its old versions are readable too.

Copies of copies are why the first step repeats: each round reaches the copies
of the workspaces the one before it repaired. Starter files come after, from
activities that may be copies themselves.

`downgrade` leaves the rows: the code before this reads them as it reads any.

Revision ID: 0002_copied_pictures_shown
Revises: 0001_indexes_that_are_asked
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op


revision: str = '0002_copied_pictures_shown'
down_revision: Union[str, Sequence[str], None] = '0001_indexes_that_are_asked'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


ADD = """
    INSERT INTO wsfs_loose_blobs (id, workspace_id, user_id, timestamp, hash, purpose, size, mime)
    SELECT DISTINCT ON (copied.target, held.hash)
           gen_random_uuid(), copied.target, copied.user_id, now(), held.hash, held.purpose, held.size, held.mime
    FROM copied JOIN wsfs_loose_blobs held ON held.workspace_id = copied.source AND held.hash = copied.digest
    WHERE NOT EXISTS (
        SELECT FROM wsfs_loose_blobs own WHERE own.workspace_id = copied.target AND own.hash = held.hash
    )
    ORDER BY copied.target, held.hash, held.timestamp
"""

FROM_CLONES = """
    WITH copied AS (
        SELECT DISTINCT clone.source_workspace_id AS source, clone.target_workspace_id AS target, clone.user_id,
               found.digest[1] AS digest
        FROM wsfs_cloned_entries clone
        JOIN wsfs_text_content made ON made.entry_id = clone.target_entry_id
        JOIN wsfs_texts whole ON whole.digest = made.seed
        CROSS JOIN LATERAL regexp_matches(whole.content, '[0-9a-f]{64}', 'g') AS found(digest)
        WHERE EXISTS (SELECT FROM wsfs_loose_blobs held WHERE held.workspace_id = clone.source_workspace_id)
    )
""" + ADD

FROM_STARTER_FILES = """
    WITH starter AS MATERIALIZED (
        SELECT DISTINCT entry.id, entry.workspace_id
        FROM given_starter_files given JOIN wsfs_entries entry ON entry.id = given.source_entry_id
        WHERE EXISTS (SELECT FROM wsfs_loose_blobs held WHERE held.workspace_id = entry.workspace_id)
    ), named AS MATERIALIZED (
        SELECT DISTINCT starter.id, starter.workspace_id AS source, found.digest[1] AS digest
        FROM starter
        JOIN wsfs_text_content wrote ON wrote.entry_id = starter.id
        LEFT JOIN wsfs_texts whole ON whole.digest = wrote.seed
        CROSS JOIN LATERAL regexp_matches(coalesce(whole.content, wrote.delta::text), '[0-9a-f]{64}', 'g')
            AS found(digest)
    ), placed AS MATERIALIZED (
        SELECT DISTINCT given.source_entry_id, given.workspace_id AS target, made.user_id, made.seed
        FROM given_starter_files given
        JOIN wsfs_entries entry ON entry.workspace_id = given.workspace_id
        JOIN wsfs_text_content made ON made.entry_id = entry.id AND made.seed IS NOT NULL
        WHERE given.source_entry_id IN (SELECT id FROM named)
    ), text AS MATERIALIZED (
        SELECT whole.digest AS seed, found.digest[1] AS digest
        FROM wsfs_texts whole
        CROSS JOIN LATERAL regexp_matches(whole.content, '[0-9a-f]{64}', 'g') AS found(digest)
        WHERE whole.digest IN (SELECT seed FROM placed)
    ), copied AS (
        SELECT named.source, placed.target, placed.user_id, named.digest
        FROM placed
        JOIN text ON text.seed = placed.seed
        JOIN named ON named.id = placed.source_entry_id AND named.digest = text.digest
    )
""" + ADD


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    connection = op.get_bind()
    added = 0
    while (count := connection.exec_driver_sql(FROM_CLONES).rowcount) > 0:
        added += count
    added += connection.exec_driver_sql(FROM_STARTER_FILES).rowcount
    print(f"0002_copied_pictures_shown: {added} pictures made readable in the files they were copied to")


def downgrade() -> None:
    pass
