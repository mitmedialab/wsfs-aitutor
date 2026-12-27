"""What a route asks FastAPI for: a database session, and who is calling
and whether they may.

Each `...Dependency` is an `Annotated` type: a route parameter typed with one
receives its value, or the request is refused before the route runs.
"""

from utils.jwt import agent_key, decode_token, user_key, version_key
from utils.time import now
from database.models.agent_token import AgentToken
from database.models.user import ID
from database.root import db
from routes import filesystems, roles


from fastapi import Depends, HTTPException, status, Request
from fastapi import Path as APIPath
from jose import ExpiredSignatureError, JWTError
from sqlmodel.ext.asyncio.session import AsyncSession
from dotenv import load_dotenv

import logging
from dataclasses import dataclass
from typing import Annotated

load_dotenv()

logger = logging.getLogger(__name__)

DBSessionDependency = Annotated[AsyncSession, Depends(db.session_dependency)]
"""A session for the route's own work, closed after the response is sent.

Held for the whole request, streaming included: a route that waits on
something slow should open its own with `db.session()` instead (see
`authorize_workspace_access`). One per request: every dependency that asks
for it gets the same session.
"""

token_prefix = "Bearer "


def refuse(request: Request, reason: str, detail: str) -> HTTPException:
    """A 401, said out loud.

    An access log line says only `401`, which is the one thing about a 401
    that was never in question. WHICH 401 it is -- a request carrying no token
    at all, a token that has run out, a token this server cannot read -- is
    the difference between a client that never authenticated, one whose
    refresh has quietly stopped renewing, and a signing key that has changed
    underneath everybody. Clients retry all three forever, so in the access
    log all three look the same: a steady drizzle of 401s that says nothing
    about which of them is happening.

    So the reason goes in the application log, next to the route that refused,
    where they can be told apart.
    """
    logger.warning("401 %s %s: %s", request.method, request.url.path, reason)
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail=detail,
        headers={"WWW-Authenticate": "Bearer"},
    )


def holds_access_token(authorization: str) -> bool:
    """Whether an `Authorization` header holds a good access token, by its
    signature alone: for `utils.big_bodies`, before a route is chosen."""
    claims = decode_token(authorization.removeprefix(token_prefix))
    return claims is not None and version_key not in claims


async def get_token_claims(request: Request) -> dict:
    """What the access token in `Authorization: Bearer` says, or a 401."""
    token = request.headers.get("Authorization")
    if token and token.startswith(token_prefix):
        token = token[len(token_prefix) :]

    if not token:
        raise refuse(request, "no bearer token", "Not authenticated")

    failure: JWTError | None = None

    def remember(error: JWTError):
        nonlocal failure
        failure = error

    token_data = decode_token(token, on_exception=remember)
    if token_data is None:
        raise refuse(
            request,
            (
                "access token expired"
                if isinstance(failure, ExpiredSignatureError)
                # `Bearer undefined` lands here, and so does a token signed
                # with a key this process no longer has. Both are worth being
                # able to see; neither is an expiry.
                else f"access token rejected ({failure})"
            ),
            "Invalid token",
        )
    if version_key in token_data:
        # A refresh token lasts a week and is meant to be good only for
        # renewing, where logging out ends it at once. Taken as an access
        # token it would be a week's bearer token that outlives the logout.
        raise refuse(request, "a refresh token sent as an access token", "Invalid token")
    return token_data


TokenClaimsDependency = Annotated[dict, Depends(get_token_claims)]


async def get_user_from_token(request: Request, claims: TokenClaimsDependency):
    """The user the access token names, or a 401. An agent's session is also
    refused once the agent token it was made with no longer stands.

    The user is not looked up: a token for an account since deleted passes.
    """
    user_id = claims.get(user_key)
    if user_id is None:
        raise refuse(request, "token carries no subject", "User not found")

    agent = claims.get(agent_key)
    if agent is not None and not await agent_token_stands(agent):
        raise refuse(request, "the agent token this session was made with no longer stands", "Invalid token")

    return ID(user_id)


async def agent_token_stands(id: str) -> bool:
    """Whether the agent token an agent's session names is still there,
    unrevoked and unexpired.

    ASKED ON EVERY REQUEST AN AGENT'S SESSION MAKES, so revoking a token ends
    what it signed in to at once, not when its access token runs out. One
    query, and only for an agent's session: a person's access token names no
    agent token, and their requests make no more queries than before.

    Its own connection, given back at once, for the reasons
    `authorize_workspace_access` gives.
    """
    try:
        key = ID(id)
    except (ValueError, TypeError, AttributeError):
        return False
    async with db.session() as session:
        agent_token = await session.get(AgentToken, key)
        return agent_token is not None and agent_token.live(now())


UserIDDependency = Annotated[ID, Depends(get_user_from_token)]
"""The signed-in user's id, from `Authorization: Bearer`; else a 401."""


async def verify_platform_admin(user_id: UserIDDependency, db_session: DBSessionDependency):
    """The caller's id if they are a platform admin; else a 403."""
    if not await roles.is_platform_admin(db_session, user_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User is not a platform admin",
        )
    return user_id


PlatformAdminIDDependency = Annotated[ID, Depends(verify_platform_admin)]
"""Running the platform: making courses and users, enrolling people."""


async def verify_admin_page_user(user_id: UserIDDependency, db_session: DBSessionDependency):
    """The caller's id if the admin page has anything for them; else a 403."""
    if not await roles.may_use_admin(db_session, user_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User administers no course",
        )
    return user_id


CourseAdminIDDependency = Annotated[ID, Depends(verify_admin_page_user)]
"""A platform admin, or somebody who staffs a course. Only the gate: a route
that touches a course also asks `roles.require_course` (or `require_activity`)
whether this user administers THAT one."""


async def refuse_agent_sessions(request: Request, claims: TokenClaimsDependency) -> None:
    """For a route an agent must never reach, whoever it signed in as.

    An agent signs in as somebody (`routes/agent_login.py`), and is them
    everywhere else; an admin's email makes it admin. But a route that hands
    back a secret, or makes a credential, would give an agent a value of its
    own: one it has seen, so could leak, and one that outlives revoking the
    token it signed in with. Such a route takes this as a dependency.
    """
    if claims.get(agent_key) is not None:
        logger.warning("403 %s %s: an agent's session", request.method, request.url.path)
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not for an agent's session.",
        )


async def authorize_workspace_access(
    workspace_id: Annotated[ID, APIPath()],
    user_id: UserIDDependency,
) -> ID:
    """Authorize the caller to READ the workspace named in the path.

    This is the `authorize` dependency `wsfs`'s router asks the host for:
    every one of its routes carries a `{workspace_id}` path parameter, and the
    package never decides who anybody is -- raising here is how we refuse.

    Who may read is `routes/filesystems.access`: for a person's work, a
    `WorkspaceSubscription` (which joining a shared workspace mints; being
    `shared` is not itself access); for course, activity and tutor files,
    the caller's role in the course. Routes that change files ask
    `authorize_workspace_write` or `authorize_workspace_reach` instead.

    OWNS ITS CONNECTION, and gives it back before the route body runs. Two
    things make that worth the extra `async with`, and neither is obvious:

    First, this is a plain coroutine rather than a dependency with `yield`.
    FastAPI closes `yield` dependencies from an exit stack that wraps sending
    the response (`routing.py`: `async with request_stack` ... `await
    response(scope, receive, send)`), so a session injected here would stay
    checked out through the route's own database work, through any external
    call it makes, and through writing the body to a client that may be slow
    -- for a `StreamingResponse` like `/wsfs/.../chat/stream`, through the
    whole life of the stream. A coroutine leaves nothing suspended, so there
    is nothing to hold.

    Second, it may not simply close an injected session, because FastAPI
    caches sub-dependencies per request: a route asking for both this and
    `DBSessionDependency` would be handed the SAME session, and closing it
    here would break the route body. Taking our own removes the trap rather
    than documenting it.
    """
    await _reach(workspace_id, user_id)
    return user_id


READ_ONLY = "You may read this workspace but not change it."
"""The detail of a 403 from `authorize_workspace_write`."""


@dataclass(frozen=True)
class Reach:
    """Who is asking, and whether they may change the workspace or only
    read it."""

    user_id: ID
    writable: bool


async def authorize_workspace_reach(
    workspace_id: Annotated[ID, APIPath()],
    user_id: UserIDDependency,
) -> Reach:
    """`authorize_workspace_access`, also saying whether the caller may write:
    for a route that takes both kinds of request, like wsfs's transactions,
    where a reader may still take a snapshot but not change a file."""
    return Reach(user_id=user_id, writable=await _reach(workspace_id, user_id) == "write")


async def authorize_workspace_write(
    workspace_id: Annotated[ID, APIPath()],
    user_id: UserIDDependency,
) -> ID:
    """Authorize the caller to CHANGE the workspace named in the path: 403
    for no access at all, and 403 (`READ_ONLY`) for read access only."""
    if await _reach(workspace_id, user_id) != "write":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=READ_ONLY)
    return user_id


async def reach_now(workspace_id: ID, user_id: ID) -> filesystems.Access | None:
    """What somebody may do in a workspace, if they may still be there: what a
    live stream asks as it goes, since its credential was checked only when it
    connected. Its own connection, for the reasons `authorize_workspace_access`
    gives."""
    async with db.reading() as session:
        return await filesystems.access(session, user_id, workspace_id)


async def _reach(workspace_id: ID, user_id: ID) -> filesystems.Access:
    """What the caller may do here, or the 403 for nothing. Its own
    connection, for the reasons `authorize_workspace_access` gives."""
    async with db.reading() as session:
        level = await filesystems.access(session, user_id, workspace_id)
    if level is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this workspace, or it does not exist.",
        )
    return level


