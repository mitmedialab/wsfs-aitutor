"""agent tokens: what an AI agent signs in with (`POST /login/agent`)

Revision ID: agent_tokens
Revises: rooms_generation
Create Date: 2026-12-15 18:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# Add SQLModel support
import sqlmodel
import sqlmodel.sql.sqltypes


# revision identifiers, used by Alembic.
revision: str = 'agent_tokens'
down_revision: Union[str, None] = 'rooms_generation'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('agent_tokens',
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('name', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('digest', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
    sa.Column('issued_by', sa.Uuid(), nullable=False),
    sa.Column('created_at', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.Column('expires_at', sa.TIMESTAMP(timezone=True), nullable=False),
    sa.Column('revoked_at', sa.TIMESTAMP(timezone=True), nullable=True),
    sa.Column('last_used_at', sa.TIMESTAMP(timezone=True), nullable=True),
    sa.ForeignKeyConstraint(['issued_by'], ['users.id'], name=op.f('agent_tokens_issued_by_fkey'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('agent_tokens_pkey'))
    )
    op.create_index(op.f('ix_agent_tokens_digest'), 'agent_tokens', ['digest'], unique=True)
    op.create_index(op.f('ix_agent_tokens_id'), 'agent_tokens', ['id'], unique=False)
    op.create_index(op.f('ix_agent_tokens_issued_by'), 'agent_tokens', ['issued_by'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_agent_tokens_issued_by'), table_name='agent_tokens')
    op.drop_index(op.f('ix_agent_tokens_id'), table_name='agent_tokens')
    op.drop_index(op.f('ix_agent_tokens_digest'), table_name='agent_tokens')
    op.drop_table('agent_tokens')
