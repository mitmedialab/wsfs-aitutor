"""Signing in as an AI agent, where a deployment allows it (`AGENT_LOGIN=1`).

`POST /login/agent` takes two headers:

    Authorization: Agent <token>        a token a platform admin issued
    X-Agent-Email: <email>              the account to sign in as

and answers with an access token like the one `/login/access_token` gives, so
every other route treats the agent as that person. Admin is had by naming an
admin's email; nothing here grants anything.

THE SESSION SAYS IT IS AN AGENT'S: its access token also names the agent
token it was made with. Every request it makes then asks whether that token
still stands, so revoking one ends its sessions at once; and a route that
would hand an agent a secret or a credential of its own refuses it outright,
admin or not (`routes.dependencies.refuse_agent_sessions`: the agent-token
routes do).

EACH HEADER ONCE. Sent twice, the server would read the first and a proxy
might check the last: an admin's email ahead of the placeholder the proxy
allowed. Either header twice is refused.

WHY THE EMAIL IS A HEADER OF ITS OWN, and the token belongs to nobody. An
agent is expected to reach this server through a proxy that swaps
placeholders for real values: the agent holds a placeholder for the token,
and one for each email it may use, and the proxy holds the real ones. Which
accounts an agent can become is then the proxy's list, kept where the agent
can't edit it. See `AGENT-LOGIN.md`.

NO REFRESH COOKIE. The other sign-ins leave a week-long refresh cookie; this
one leaves nothing, and an agent signs in again when its access token runs
out. A refresh cookie would outlive the token that got it: revoking the token
would not end it, and ending it means logging out the person it names on
every device.

EVERY REFUSAL IS THE SAME 401, so a caller learns nothing from the difference
between a wrong token and a wrong email. The log says which it was, and names
the token by the name it was issued under, never by its value. The email is
logged quoted and cut short, and not at all when it holds something shaped
like a token, as it does when a proxy swaps the wrong header.

EVERY USE IS A WARNING in the log, a sign-in as much as a refusal. Not because
a sign-in is wrong: the server runs under `fastapi run`, which gives the root
logger no handler, and Python's last resort then prints warnings and nothing
quieter. Logged as info, an agent signing in would be logged nowhere.
"""

from __future__ import annotations

import logging
import os
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Request, status
from sqlmodel import col, select

from database.models.agent_token import PREFIX, AgentToken, digest
from database.models.user import User
from routes.auth import AccessToken, access_token_expiration, create_access_token, prefix
from routes.dependencies import DBSessionDependency
from utils.time import now

router = APIRouter(prefix=prefix)

logger = logging.getLogger(__name__)


def is_enabled() -> bool:
    """Off unless the deployment says `AGENT_LOGIN=1`, exactly."""
    return os.getenv("AGENT_LOGIN") == "1"


def _refuse(reason: str, *args: object) -> HTTPException:
    logger.warning("agent sign-in refused: " + reason, *args)
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Agent sign-in refused.",
        headers={"WWW-Authenticate": "Agent"},
    )


EMAIL_CHARACTERS_SHOWN = 80
"""Characters of an email the log shows at most."""

ONCE = ("authorization", "x-agent-email")
"""The headers a sign-in refuses to be given more than once."""


def _quote_email(email: str | None) -> str:
    """An email as the log may show it: quoted, so a control character in it
    is seen rather than acted on; cut short; and never a token."""
    if not email:
        return "(no email)"
    if PREFIX in email.lower():
        return "(not shown: it holds what looks like an agent token)"
    return repr(email[:EMAIL_CHARACTERS_SHOWN]) + ("..." if len(email) > EMAIL_CHARACTERS_SHOWN else "")


def _read_token(authorization: str | None) -> str | None:
    """The token in `Authorization: Agent <token>`; the scheme in any case."""
    scheme, _, credentials = (authorization or "").strip().partition(" ")
    if scheme.lower() != "agent":
        return None
    return credentials.strip() or None


@router.post(
    "/agent",
    operation_id="auth.agent",
    responses={
        401: {"description": "Refused: the token, or the email, or both."},
        404: {"description": "This deployment doesn't allow agents to sign in."},
    },
)
async def agent_login(
    request: Request,
    db_session: DBSessionDependency,
    authorization: Annotated[str | None, Header()] = None,
    x_agent_email: Annotated[str | None, Header()] = None,
) -> AccessToken.Response:
    """Sign in as the account `X-Agent-Email` names, with the agent token in
    `Authorization: Agent <token>`. Answers an access token, and leaves no
    refresh cookie.

    404 unless the deployment sets `AGENT_LOGIN=1`. Every refusal is the same
    401; the log says which it was. See the module's docstring.
    """
    if not is_enabled():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")

    for header in ONCE:
        if len(request.headers.getlist(header)) > 1:
            raise _refuse("%s given twice or more", header)

    # Lower-cased, as the other sign-ins lower-case what their provider says.
    email = (x_agent_email or "").strip().lower()
    email_label = _quote_email(email)

    token = _read_token(authorization)
    if token is None:
        raise _refuse("no agent token, as %s", email_label)

    agent_token = (
        await db_session.exec(select(AgentToken).where(col(AgentToken.digest) == digest(token)))
    ).one_or_none()
    if agent_token is None:
        raise _refuse("unknown token, as %s", email_label)
    name = agent_token.name
    at = now()
    if not agent_token.live(at):
        raise _refuse(
            "token %r is %s, as %s", name, "revoked" if agent_token.revoked_at is not None else "expired", email_label
        )
    if not email:
        raise _refuse("token %r named no email", name)

    user = (await User.Get(db_session, lambda cls: cls.email == email)).one_or_none()
    if user is None:
        raise _refuse("token %r, as %s: no account has that email", name, email_label)
    user_id = user.id
    agent_token_id = agent_token.id

    agent_token.last_used_at = at
    db_session.add(agent_token)
    await db_session.commit()

    logger.warning("agent sign-in: token %r signed in as %s", name, email_label)
    return AccessToken.Response(
        access_token=create_access_token(user_id, agent=agent_token_id),
        expiration_milliseconds=access_token_expiration.total_seconds() * 1000,
    )
