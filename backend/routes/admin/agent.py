"""Agent tokens, for a platform admin: issue one, list them, revoke one.

A token is shown once, in the answer that issues it, and never again: only
its digest is kept (`database.models.agent_token`). What it is for, and how
an agent uses it, is in `routes/agent_login.py` and `AGENT-LOGIN.md`.

Issuing works whether or not this deployment lets agents sign in
(`AGENT_LOGIN`), so tokens can be ready before it is switched on; the list
says which it is.

NOT FOR AN AGENT, even one signed in as an admin: all three refuse an
agent's session (`routes.dependencies.refuse_agent_sessions`).
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, StringConstraints
from sqlmodel import col, select

from database.models.agent_token import AgentToken, digest, mint
from database.models.user import User
from routes.admin.auth import admin_prefix
from routes.agent_login import is_enabled
from routes.dependencies import PlatformAdminIDDependency, DBSessionDependency, refuse_agent_sessions
from utils.base58 import decode_uuid, encode_uuid
from utils.time import now

# Never an agent's: an agent signed in as an admin would be handed a token of
# its own here, seen, and outliving the one it signed in with.
router = APIRouter(prefix=admin_prefix + "/agent", dependencies=[Depends(refuse_agent_sessions)])

LONGEST = 365
"""Days a token may last at most. Every token runs out: a forgotten one
should not work forever."""


class AgentTokenEntry(BaseModel):
    """An agent token as the admin page lists it: never the token itself."""

    id: str
    """Its encoded id: what `/admin/agent/token/revoke` takes."""
    name: str
    issued_by: str
    """The issuing admin's email."""
    created_at: datetime
    expires_at: datetime
    revoked_at: datetime | None
    """When it was revoked; null while it stands."""
    last_used_at: datetime | None
    """Its last sign-in; null if it has made none."""


class AgentTokens(BaseModel):
    enabled: bool
    """Whether this deployment lets agents sign in (`AGENT_LOGIN=1`)."""
    tokens: list[AgentTokenEntry]
    """Newest first."""


class IssueAgentToken(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    """What it's for, or who holds it: the log names a token by this."""
    days: int = Field(ge=1, le=LONGEST)
    """How long it lasts, from now."""


class IssuedAgentToken(BaseModel):
    token: str
    """The token itself. This is the only time it is shown."""
    entry: AgentTokenEntry


class RevokeAgentToken(BaseModel):
    id: str
    """The token's encoded id, from its entry (not the token itself)."""


def _entry(token: AgentToken, issuer: str) -> AgentTokenEntry:
    return AgentTokenEntry(
        id=encode_uuid(token.id),
        name=token.name,
        issued_by=issuer,
        created_at=token.created_at,
        expires_at=token.expires_at,
        revoked_at=token.revoked_at,
        last_used_at=token.last_used_at,
    )


@router.get("/tokens", operation_id="admin.agent.tokens")
async def list_agent_tokens(db: DBSessionDependency, user_id: PlatformAdminIDDependency) -> AgentTokens:
    """Every agent token ever issued, revoked and expired ones too."""
    rows = (
        await db.exec(
            select(AgentToken, User.email)
            .join(User, col(User.id) == col(AgentToken.issued_by))
            .order_by(col(AgentToken.created_at).desc())
        )
    ).all()
    return AgentTokens(enabled=is_enabled(), tokens=[_entry(token, email) for token, email in rows])


@router.post("/token", operation_id="admin.agent.token.issue")
async def issue_agent_token(
    request: IssueAgentToken, db: DBSessionDependency, user_id: PlatformAdminIDDependency
) -> IssuedAgentToken:
    """A new agent token, shown in this answer and never again."""
    issuer = await User.Get_Email(db, user_id)
    token = mint()
    row = AgentToken(
        name=request.name,
        digest=digest(token),
        issued_by=user_id,
        expires_at=now() + timedelta(days=request.days),
    )
    db.add(row)
    await db.commit()
    return IssuedAgentToken(token=token, entry=_entry(row, issuer or ""))


@router.post("/token/revoke", operation_id="admin.agent.token.revoke")
async def revoke_agent_token(
    request: RevokeAgentToken, db: DBSessionDependency, user_id: PlatformAdminIDDependency
) -> AgentTokenEntry:
    """Stops the token signing in from now on. An access token it already
    got lasts out its few minutes. Revoking twice keeps the first time."""
    try:
        id = decode_uuid(request.id)
    except ValueError:
        id = None
    row = (
        (
            await db.exec(
                select(AgentToken, User.email)
                .join(User, col(User.id) == col(AgentToken.issued_by))
                .where(col(AgentToken.id) == id)
            )
        ).one_or_none()
        if id is not None
        else None
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such agent token.")
    token, issuer = row
    if token.revoked_at is None:
        token.revoked_at = now()
        db.add(token)
        await db.commit()
    return _entry(token, issuer)
