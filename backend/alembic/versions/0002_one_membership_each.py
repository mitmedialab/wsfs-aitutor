"""one membership each: unique enrollments, subscriptions and activity blocks

Audit finding D7. `course_enrollments`, `workspace_subscriptions` and the two
activity-block tables had no uniqueness, so a double submit (two tabs, a double
click, an LTI launch racing an admin's enroll) could store two rows, and every
later `.one_or_none()` / `.one()` on them answered 500.

A DATA MIGRATION, so it follows the rules in backend/MIGRATIONS.md:

1. Duplicates are resolved by a stated rule: LEAST PRIVILEGE, because these
   are authorization rows and the old code's answer was arbitrary (`.first()`
   with no ORDER BY), so no surviving row can claim to be "what the app meant":
   - an enrollment keeps its LEAST privileged role (student < assistant <
     instructor). Keeping the most privileged would promote, for example, a TA
     an admin had since demoted back to assistant. An admin re-grants a role
     in one click; a wrongly kept one is silent;
   - a subscription keeps the one made by a guest link if there is one: it
     lapses when the link is revoked, where a regular one would not;
   - a block is a fact; identical duplicates collapse to one.
   Ties go to the smallest id, so the outcome does not depend on scan order.
   Every person whose rows changed is listed in `migration_archive`; the
   query that names them for an admin to review is in MIGRATIONS.md, and the
   upgrade prints how many rows each table lost.
2. Nothing is deleted without a copy: every row removed is written first to
   `migration_archive` (revision, table, the row as JSON), which no model owns
   and no downgrade drops.
3. It is idempotent and safe to run on a database with no duplicates, and it
   takes a short lock_timeout so it fails fast rather than queueing behind
   live traffic.

Revision ID: 0002_one_membership_each
Revises: 0001_heads
Create Date: 2026-12-19
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0002_one_membership_each"
down_revision: Union[str, None] = "0001_heads"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

ARCHIVE = """
CREATE TABLE IF NOT EXISTS migration_archive (
    id bigserial PRIMARY KEY,
    revision text NOT NULL,
    table_name text NOT NULL,
    row jsonb NOT NULL,
    archived_at timestamptz NOT NULL DEFAULT now()
)
"""

# (table, the columns that must be unique together, the ORDER BY that ranks
# which duplicate is kept: the first row of each group survives)
GROUPS = [
    (
        "course_enrollments",
        ("user_id", "course_id"),
        "CASE role WHEN 'student' THEN 0 WHEN 'assistant' THEN 1 ELSE 2 END, id",
        "ix_course_enrollments_one_per_person",
    ),
    (
        "workspace_subscriptions",
        ("workspace_id", "user_id"),
        "by_guest_link DESC, id",
        "ix_workspace_subscriptions_one_per_person",
    ),
    (
        "activity_role_access_blocks",
        ("activity_id", "role"),
        "id",
        "ix_activity_role_access_blocks_one_per_role",
    ),
    (
        "activity_user_access_blocks",
        ("activity_id", "user_id"),
        "id",
        "ix_activity_user_access_blocks_one_per_person",
    ),
]


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.execute(ARCHIVE)
    for table, columns, rank, index in GROUPS:
        key = ", ".join(columns)
        # The losers of each group: every row but the first by `rank`.
        losers = f"""
            SELECT id FROM (
                SELECT id, row_number() OVER (PARTITION BY {key} ORDER BY {rank}) AS n
                FROM {table}
            ) ranked WHERE n > 1
        """
        op.execute(
            f"""
            INSERT INTO migration_archive (revision, table_name, row)
            SELECT '{revision}', '{table}', to_jsonb(t) FROM {table} t WHERE t.id IN ({losers})
            """
        )
        removed = op.get_bind().execute(sa.text(f"DELETE FROM {table} WHERE id IN ({losers})")).rowcount
        if removed:
            print(f"0002_one_membership_each: {table}: {removed} duplicate row(s) archived and removed")
        # These tables are small (one row per person per course or workspace),
        # so a plain unique index under the lock is fine. For a big table, see
        # MIGRATIONS.md: CREATE UNIQUE INDEX CONCURRENTLY in an autocommit block.
        op.create_index(index, table, list(columns), unique=True)


def downgrade() -> None:
    # The indexes go; the archived rows stay (rule 2), and nothing is
    # re-duplicated: a downgrade never invents data.
    for table, _, _, index in reversed(GROUPS):
        op.drop_index(index, table_name=table)
