"""heads: current state per entry, positions per workspace

What this adds, and why (see `wsfs/models.py` `Head` and `WorkspaceHead`):

- `wsfs_heads`, one row per entry holding what its newest log rows say. Kept
  by the choke point in the same transaction as the logs; built here from
  the logs, for every entry that exists.
- `wsfs_workspace_heads`, one row per workspace holding its last stream
  position. Every unit of work locks it before reading and takes positions
  from it, so the database arbitrates writers. Built here as the highest
  position in each workspace's logs.
- UNIQUE (entry_id, position) on each of the five logs, in place of the plain
  index of the same name. If a database already holds two rows of one
  property at one position -- what two processes writing one workspace could
  leave (the audit's F1) -- this refuses to run and names them, because that
  history needs a person to look at it, not a migration to paper over it.
- Drops indexes that duplicate others: `ix_*_id` beside every primary key of
  a client-minted table, `ix_*_entry_id` where `(entry_id, position)` or
  `(entry_id, timestamp)` leads with it, and the logs' global `ix_*_position`,
  which no query scopes by.

RUN WITH THE APP STOPPED. A process running the previous revision counts
positions in its own memory; one left running beside this would issue
numbers the table does not know about.

Revision ID: 0001_heads
Revises: initial
Create Date: 2026-12-19

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes


revision: str = '0001_heads'
down_revision: Union[str, None] = 'initial'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

LOGS = ("wsfs_names", "wsfs_parentage", "wsfs_deletions", "wsfs_text_content", "wsfs_blob_content")


def _refuse_duplicate_positions() -> None:
    connection = op.get_bind()
    found = []
    for log in LOGS:
        rows = connection.execute(sa.text(
            f"SELECT entry_id, position, count(*) FROM {log} "
            "GROUP BY entry_id, position HAVING count(*) > 1 LIMIT 20"
        )).all()
        found += [f"{log}: entry {entry} position {position} x{n}" for entry, position, n in rows]
    if found:
        raise RuntimeError(
            "Some entries hold two rows of one property at one position, which "
            "only a second writer could have made; their history does not fold. "
            "Repair them before upgrading:\n  " + "\n  ".join(found)
        )


BACKFILL_HEADS = """
INSERT INTO wsfs_heads (
    entry_id, workspace_id,
    name, name_version, name_position,
    parent_entry_id, parent_version,
    deleted, deleted_version,
    content_version, content_position, content_kind, content_accepted_at, content_offset,
    modified_version, modified_accepted_at, modified_offset)
SELECT e.id, e.workspace_id,
       n.name, n.id, n.position,
       p.parent_entry_id, p.id,
       d.deleted, d.id,
       c.id, c.position, c.kind, c.timestamp, c.utc_offset,
       m.id, m.timestamp, m.utc_offset
FROM wsfs_entries e
JOIN LATERAL (SELECT * FROM wsfs_names x WHERE x.entry_id = e.id
              ORDER BY x.position DESC LIMIT 1) n ON true
JOIN LATERAL (SELECT * FROM wsfs_parentage x WHERE x.entry_id = e.id
              ORDER BY x.position DESC LIMIT 1) p ON true
JOIN LATERAL (SELECT * FROM wsfs_deletions x WHERE x.entry_id = e.id
              ORDER BY x.position DESC LIMIT 1) d ON true
LEFT JOIN LATERAL (
    SELECT * FROM (
        (SELECT x.id, x.position, 'text' AS kind, x.timestamp, x.utc_offset
         FROM wsfs_text_content x WHERE x.entry_id = e.id ORDER BY x.position DESC LIMIT 1)
        UNION ALL
        (SELECT x.id, x.position, 'binary' AS kind, x.timestamp, x.utc_offset
         FROM wsfs_blob_content x WHERE x.entry_id = e.id ORDER BY x.position DESC LIMIT 1)
    ) both_logs ORDER BY position DESC LIMIT 1) c ON true
CROSS JOIN LATERAL (
    SELECT v.id, v.timestamp, v.utc_offset
    FROM (VALUES (1, n.id, n.position, n.timestamp, n.utc_offset),
                 (2, p.id, p.position, p.timestamp, p.utc_offset),
                 (3, d.id, d.position, d.timestamp, d.utc_offset),
                 (4, c.id, c.position, c.timestamp, c.utc_offset))
         AS v(rank, id, position, timestamp, utc_offset)
    WHERE v.id IS NOT NULL
    ORDER BY v.position DESC, v.rank LIMIT 1) m
"""
"""Exactly what `tree.Tree` used to compute on every read: inner joins on the
three placing logs (an entry missing one was never in the tree), the newer
of the two content logs, and the entry's mtime as the row that landed last."""

BACKFILL_POSITIONS = """
INSERT INTO wsfs_workspace_heads (workspace_id, position)
SELECT e.workspace_id, max(x.position)
FROM wsfs_entries e
JOIN (SELECT entry_id, position FROM wsfs_names
      UNION ALL SELECT entry_id, position FROM wsfs_parentage
      UNION ALL SELECT entry_id, position FROM wsfs_deletions
      UNION ALL SELECT entry_id, position FROM wsfs_text_content
      UNION ALL SELECT entry_id, position FROM wsfs_blob_content) x ON x.entry_id = e.id
GROUP BY e.workspace_id
"""


ONE_LIVE_NAME = """
ALTER TABLE wsfs_heads ADD CONSTRAINT wsfs_heads_one_live_name
EXCLUDE USING btree (
    workspace_id WITH =,
    COALESCE(parent_entry_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    name WITH =)
WHERE (NOT deleted) DEFERRABLE INITIALLY DEFERRED
"""
"""Name uniqueness among live siblings, which the controller's queue used to
be the only thing holding. Deferred to commit: a create that collides is
applied as asked and renamed at the end of its unit of work."""


def _refuse_two_live_names() -> None:
    rows = op.get_bind().execute(sa.text(
        "SELECT workspace_id, parent_entry_id, name, count(*) FROM wsfs_heads WHERE NOT deleted "
        "GROUP BY 1, 2, 3 HAVING count(*) > 1 LIMIT 20"
    )).all()
    if rows:
        raise RuntimeError(
            "Some folders hold two live entries of one name, which only a second "
            "writer could have made. Rename one of each before upgrading:\n  "
            + "\n  ".join(f"workspace {w} folder {p} name {n!r} x{c}" for w, p, n, c in rows)
        )


def upgrade() -> None:
    _refuse_duplicate_positions()
    op.create_table('wsfs_workspace_heads',
    sa.Column('workspace_id', sa.Uuid(), nullable=False),
    sa.Column('position', sa.Integer(), nullable=False),
    sa.ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], name=op.f('wsfs_workspace_heads_workspace_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('workspace_id', name=op.f('wsfs_workspace_heads_pkey'))
    )
    op.create_table('wsfs_heads',
    sa.Column('entry_id', sa.Uuid(), nullable=False),
    sa.Column('workspace_id', sa.Uuid(), nullable=False),
    sa.Column('name', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('name_version', sa.Uuid(), nullable=False),
    sa.Column('name_position', sa.Integer(), nullable=False),
    sa.Column('parent_entry_id', sa.Uuid(), nullable=True),
    sa.Column('parent_version', sa.Uuid(), nullable=False),
    sa.Column('deleted', sa.Boolean(), nullable=False),
    sa.Column('deleted_version', sa.Uuid(), nullable=False),
    sa.Column('content_version', sa.Uuid(), nullable=True),
    sa.Column('content_position', sa.Integer(), nullable=True),
    sa.Column('content_kind', sqlmodel.sql.sqltypes.AutoString(), nullable=True),
    sa.Column('content_accepted_at', sa.TIMESTAMP(timezone=True), nullable=True),
    sa.Column('content_offset', sa.Integer(), nullable=True),
    sa.Column('modified_version', sa.Uuid(), nullable=False),
    sa.Column('modified_accepted_at', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.Column('modified_offset', sa.Integer(), nullable=True),
    sa.ForeignKeyConstraint(['entry_id'], ['wsfs_entries.id'], name=op.f('wsfs_heads_entry_id_fkey'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], name=op.f('wsfs_heads_workspace_id_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('entry_id', name=op.f('wsfs_heads_pkey'))
    )
    op.create_index('ix_wsfs_heads_siblings', 'wsfs_heads', ['workspace_id', 'parent_entry_id', 'name'], unique=False)
    op.execute(BACKFILL_HEADS)
    op.execute(BACKFILL_POSITIONS)
    _refuse_two_live_names()
    op.execute(ONE_LIVE_NAME)
    op.drop_index(op.f('ix_wsfs_blob_content_entry_id'), table_name='wsfs_blob_content')
    op.drop_index(op.f('ix_wsfs_blob_content_id'), table_name='wsfs_blob_content')
    op.drop_index(op.f('ix_wsfs_blob_content_position'), table_name='wsfs_blob_content')
    op.drop_index(op.f('ix_wsfs_blob_content_entry_position'), table_name='wsfs_blob_content')
    op.create_index('ix_wsfs_blob_content_entry_position', 'wsfs_blob_content', ['entry_id', 'position'], unique=True)
    op.drop_index(op.f('ix_wsfs_chat_questions_id'), table_name='wsfs_chat_questions')
    op.drop_index(op.f('ix_wsfs_deletions_entry_id'), table_name='wsfs_deletions')
    op.drop_index(op.f('ix_wsfs_deletions_id'), table_name='wsfs_deletions')
    op.drop_index(op.f('ix_wsfs_deletions_position'), table_name='wsfs_deletions')
    op.drop_index(op.f('ix_wsfs_deletions_entry_position'), table_name='wsfs_deletions')
    op.create_index('ix_wsfs_deletions_entry_position', 'wsfs_deletions', ['entry_id', 'position'], unique=True)
    op.drop_index(op.f('ix_wsfs_entries_id'), table_name='wsfs_entries')
    op.drop_index(op.f('ix_wsfs_executions_entry_id'), table_name='wsfs_executions')
    op.drop_index(op.f('ix_wsfs_executions_id'), table_name='wsfs_executions')
    op.drop_index(op.f('ix_wsfs_names_entry_id'), table_name='wsfs_names')
    op.drop_index(op.f('ix_wsfs_names_id'), table_name='wsfs_names')
    op.drop_index(op.f('ix_wsfs_names_position'), table_name='wsfs_names')
    op.drop_index(op.f('ix_wsfs_names_entry_position'), table_name='wsfs_names')
    op.create_index('ix_wsfs_names_entry_position', 'wsfs_names', ['entry_id', 'position'], unique=True)
    op.drop_index(op.f('ix_wsfs_parentage_entry_id'), table_name='wsfs_parentage')
    op.drop_index(op.f('ix_wsfs_parentage_id'), table_name='wsfs_parentage')
    op.drop_index(op.f('ix_wsfs_parentage_position'), table_name='wsfs_parentage')
    op.drop_index(op.f('ix_wsfs_parentage_entry_position'), table_name='wsfs_parentage')
    op.create_index('ix_wsfs_parentage_entry_position', 'wsfs_parentage', ['entry_id', 'position'], unique=True)
    op.drop_index(op.f('ix_wsfs_text_content_entry_id'), table_name='wsfs_text_content')
    op.drop_index(op.f('ix_wsfs_text_content_id'), table_name='wsfs_text_content')
    op.drop_index(op.f('ix_wsfs_text_content_position'), table_name='wsfs_text_content')
    op.drop_index(op.f('ix_wsfs_text_content_entry_position'), table_name='wsfs_text_content')
    op.create_index('ix_wsfs_text_content_entry_position', 'wsfs_text_content', ['entry_id', 'position'], unique=True)




def downgrade() -> None:
    op.execute("ALTER TABLE wsfs_heads DROP CONSTRAINT wsfs_heads_one_live_name")
    op.drop_index('ix_wsfs_text_content_entry_position', table_name='wsfs_text_content')
    op.create_index(op.f('ix_wsfs_text_content_entry_position'), 'wsfs_text_content', ['entry_id', 'position'], unique=False)
    op.create_index(op.f('ix_wsfs_text_content_position'), 'wsfs_text_content', ['position'], unique=False)
    op.create_index(op.f('ix_wsfs_text_content_id'), 'wsfs_text_content', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_text_content_entry_id'), 'wsfs_text_content', ['entry_id'], unique=False)
    op.drop_index('ix_wsfs_parentage_entry_position', table_name='wsfs_parentage')
    op.create_index(op.f('ix_wsfs_parentage_entry_position'), 'wsfs_parentage', ['entry_id', 'position'], unique=False)
    op.create_index(op.f('ix_wsfs_parentage_position'), 'wsfs_parentage', ['position'], unique=False)
    op.create_index(op.f('ix_wsfs_parentage_id'), 'wsfs_parentage', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_parentage_entry_id'), 'wsfs_parentage', ['entry_id'], unique=False)
    op.drop_index('ix_wsfs_names_entry_position', table_name='wsfs_names')
    op.create_index(op.f('ix_wsfs_names_entry_position'), 'wsfs_names', ['entry_id', 'position'], unique=False)
    op.create_index(op.f('ix_wsfs_names_position'), 'wsfs_names', ['position'], unique=False)
    op.create_index(op.f('ix_wsfs_names_id'), 'wsfs_names', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_names_entry_id'), 'wsfs_names', ['entry_id'], unique=False)
    op.create_index(op.f('ix_wsfs_executions_id'), 'wsfs_executions', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_executions_entry_id'), 'wsfs_executions', ['entry_id'], unique=False)
    op.create_index(op.f('ix_wsfs_entries_id'), 'wsfs_entries', ['id'], unique=False)
    op.drop_index('ix_wsfs_deletions_entry_position', table_name='wsfs_deletions')
    op.create_index(op.f('ix_wsfs_deletions_entry_position'), 'wsfs_deletions', ['entry_id', 'position'], unique=False)
    op.create_index(op.f('ix_wsfs_deletions_position'), 'wsfs_deletions', ['position'], unique=False)
    op.create_index(op.f('ix_wsfs_deletions_id'), 'wsfs_deletions', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_deletions_entry_id'), 'wsfs_deletions', ['entry_id'], unique=False)
    op.create_index(op.f('ix_wsfs_chat_questions_id'), 'wsfs_chat_questions', ['id'], unique=False)
    op.drop_index('ix_wsfs_blob_content_entry_position', table_name='wsfs_blob_content')
    op.create_index(op.f('ix_wsfs_blob_content_entry_position'), 'wsfs_blob_content', ['entry_id', 'position'], unique=False)
    op.create_index(op.f('ix_wsfs_blob_content_position'), 'wsfs_blob_content', ['position'], unique=False)
    op.create_index(op.f('ix_wsfs_blob_content_id'), 'wsfs_blob_content', ['id'], unique=False)
    op.create_index(op.f('ix_wsfs_blob_content_entry_id'), 'wsfs_blob_content', ['entry_id'], unique=False)
    op.drop_index('ix_wsfs_heads_siblings', table_name='wsfs_heads')
    op.drop_table('wsfs_heads')
    op.drop_table('wsfs_workspace_heads')
