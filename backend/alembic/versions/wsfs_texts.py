"""wsfs_texts: a create's text is stored once, however many files share it

Revision ID: wsfs_texts
Revises: lti
Create Date: 2026-12-16 22:00:00.000000

A create's version row in `wsfs_text_content` may name its text by digest
(`seed`) in `wsfs_texts` instead of holding it in its delta. See
`wsfs.models.SharedText`.

THE UPGRADE CONVERTS WHAT IS ALREADY STORED. Every create whose delta is the
insert of a non-empty text -- every starter file placed so far, in every
workspace -- becomes a seed row, its text stored once in `wsfs_texts`, and the
text cache rows still anchored at such a create are dropped: the cache is
derived, and a file never written since its create folds from the empty text
through one delta. So a deployment's duplicate starter text is reclaimed by
the upgrade (after a VACUUM), not only for workspaces made after it. A create
is told from a write by its transaction: a create writes a `wsfs_deletions`
row with the same id, and a write never does.

THE DOWNGRADE turns every seed row back into the insert delta it stands for,
so the text every version token names is unchanged both ways. The cache rows
the upgrade dropped are not made again; they were never needed.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import sqlmodel
import sqlmodel.sql.sqltypes

# revision identifiers, used by Alembic.
revision: str = 'wsfs_texts'
down_revision: Union[str, None] = 'lti'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('wsfs_texts',
    sa.Column('digest', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('content', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('size', sa.Integer(), nullable=False),
    sa.PrimaryKeyConstraint('digest', name=op.f('wsfs_texts_pkey'))
    )
    op.add_column('wsfs_text_content', sa.Column('seed', sqlmodel.sql.sqltypes.AutoString(), nullable=True))
    op.create_foreign_key(op.f('wsfs_text_content_seed_fkey'), 'wsfs_text_content', 'wsfs_texts', ['seed'], ['digest'])
    op.create_check_constraint(op.f('wsfs_text_content_seed_or_delta_check'), 'wsfs_text_content', "seed IS NULL OR delta = '[]'::jsonb")

    op.execute("""
        CREATE TEMPORARY TABLE wsfs_seeding AS
        SELECT t.id, t.delta->0->>'insert' AS content,
               encode(sha256(convert_to(t.delta->0->>'insert', 'UTF8')), 'hex') AS digest
        FROM wsfs_text_content t
        WHERE jsonb_typeof(t.delta) = 'array'
          AND jsonb_array_length(t.delta) = 1
          AND jsonb_typeof(t.delta->0->'insert') = 'string'
          AND (SELECT count(*) FROM jsonb_object_keys(t.delta->0)) = 1
          AND t.delta->0->>'insert' <> ''
          AND EXISTS (SELECT 1 FROM wsfs_deletions d WHERE d.id = t.id)
    """)
    op.execute("""
        INSERT INTO wsfs_texts (digest, content, size)
        SELECT DISTINCT digest, content, octet_length(convert_to(content, 'UTF8'))
        FROM wsfs_seeding
        ON CONFLICT DO NOTHING
    """)
    op.execute("""
        UPDATE wsfs_text_content t SET seed = s.digest, delta = '[]'::jsonb
        FROM wsfs_seeding s WHERE t.id = s.id
    """)
    op.execute("""
        DELETE FROM wsfs_text_cache c USING wsfs_seeding s WHERE c.content_id = s.id
    """)
    op.execute("DROP TABLE wsfs_seeding")


def downgrade() -> None:
    op.execute("""
        UPDATE wsfs_text_content t
        SET delta = jsonb_build_array(jsonb_build_object('insert', s.content)), seed = NULL
        FROM wsfs_texts s WHERE t.seed = s.digest
    """)
    op.drop_constraint(op.f('wsfs_text_content_seed_or_delta_check'), 'wsfs_text_content', type_='check')
    op.drop_constraint(op.f('wsfs_text_content_seed_fkey'), 'wsfs_text_content', type_='foreignkey')
    op.drop_column('wsfs_text_content', 'seed')
    op.drop_table('wsfs_texts')
