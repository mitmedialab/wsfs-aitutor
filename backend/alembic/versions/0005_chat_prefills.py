"""What went with each question before the tutor saw it: `wsfs_chat_prefills`.

Revision ID: 0005_chat_prefills
Revises: 0004_authored_rows_restrict

A new table, empty, that nothing yet reads: no rows are touched, and the
only lock is on the new table and, briefly, on `wsfs_chat_answers` for its
foreign key. It still gives up after 5 s rather than queue behind open
transactions on that table (MIGRATIONS.md rule 8).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel
import sqlmodel.sql.sqltypes
from sqlalchemy.dialects import postgresql

revision: str = "0005_chat_prefills"
down_revision: Union[str, None] = "0004_authored_rows_restrict"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '5s'")
    op.create_table(
        "wsfs_chat_prefills",
        sa.Column("timestamp", sa.TIMESTAMP(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("answer_id", sa.Uuid(), nullable=False),
        sa.Column("decider", sqlmodel.sql.sqltypes.AutoString(), nullable=True),
        sa.Column("model", sqlmodel.sql.sqltypes.AutoString(), nullable=True),
        sa.Column("outcome", sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column("milliseconds", sa.Integer(), nullable=False),
        sa.Column("decision_milliseconds", sa.Integer(), nullable=True),
        sa.Column("rule", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("probabilities", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("chosen", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("error", sqlmodel.sql.sqltypes.AutoString(), nullable=True),
        sa.Column("cost", sa.Float(), nullable=True),
        sa.CheckConstraint(
            "outcome IN ('rule', 'nothing to decide', 'decided', 'late', 'failed')",
            name=op.f("wsfs_chat_prefills_a_known_outcome_check"),
        ),
        sa.ForeignKeyConstraint(
            ["answer_id"],
            ["wsfs_chat_answers.id"],
            name=op.f("wsfs_chat_prefills_answer_id_fkey"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("wsfs_chat_prefills_pkey")),
        sa.UniqueConstraint("answer_id", name=op.f("wsfs_chat_prefills_answer_id_key")),
    )
    op.create_index(op.f("ix_wsfs_chat_prefills_answer_id"), "wsfs_chat_prefills", ["answer_id"], unique=False)
    op.create_index(op.f("ix_wsfs_chat_prefills_id"), "wsfs_chat_prefills", ["id"], unique=False)
    op.create_index(op.f("ix_wsfs_chat_prefills_timestamp"), "wsfs_chat_prefills", ["timestamp"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_wsfs_chat_prefills_timestamp"), table_name="wsfs_chat_prefills")
    op.drop_index(op.f("ix_wsfs_chat_prefills_id"), table_name="wsfs_chat_prefills")
    op.drop_index(op.f("ix_wsfs_chat_prefills_answer_id"), table_name="wsfs_chat_prefills")
    op.drop_table("wsfs_chat_prefills")
