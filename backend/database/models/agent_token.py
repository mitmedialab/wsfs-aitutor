"""Tokens an AI agent signs in with (`POST /login/agent`, see `AGENT-LOGIN.md`).

A platform admin issues one from the admin panel and sees it once. Only its
SHA-256 is kept: a token is 32 random bytes, so it cannot be guessed, and a
fast hash is enough to look it up without holding anything that would let
somebody who reads this table sign in.

A TOKEN IS NOT ANYBODY. It names no account: each sign-in names one, by
email, in a header of its own. An agent is expected to reach this server
through a proxy that swaps placeholders for real values, so it holds a
placeholder for the token and one for each email it may sign in as, and the
proxy decides which emails those are. See `routes/agent_login.py`.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import datetime
from typing import Any, cast

from sqlalchemy import TIMESTAMP
from sqlalchemy.types import TypeEngine
from sqlmodel import Field

from database.models.user import User
from database.sqlmodel_utils.associations import ID, ForeignKeyField, WithID
from database.sqlmodel_utils.tablenames import tablename
from utils.time import now

_WHEN = cast(type[TypeEngine[Any]], TIMESTAMP(timezone=True))

PREFIX = "wsfs_agent_"
"""Every token starts with this, so a secret scanner (this repository's own
`scripts/scan.py` included) can recognize one that leaked."""


def mint() -> str:
    """A new token: the prefix and 32 random bytes, URL-safe."""
    return PREFIX + secrets.token_urlsafe(32)


def digest(token: str) -> str:
    """What is kept of a token, and what a presented one is looked up by."""
    return hashlib.sha256(token.encode()).hexdigest()


class AgentToken(WithID, tablename("custom", "agent_tokens"), table=True):
    name: str = Field(nullable=False, description="What the admin who issued it called it.")
    digest: str = Field(
        nullable=False,
        unique=True,
        index=True,
        description="The token's SHA-256, hex. The token itself is never stored.",
    )
    issued_by: ID = ForeignKeyField(User, ondelete="CASCADE", description="The admin who issued it.")
    created_at: datetime = Field(default_factory=now, sa_type=_WHEN, nullable=False)
    expires_at: datetime = Field(sa_type=_WHEN, nullable=False)
    revoked_at: datetime | None = Field(default=None, sa_type=_WHEN, nullable=True)
    last_used_at: datetime | None = Field(
        default=None,
        sa_type=_WHEN,
        nullable=True,
        description="The last sign-in it made.",
    )

    def live(self, at: datetime) -> bool:
        """Neither revoked nor past its expiry."""
        return self.revoked_at is None and at < self.expires_at
