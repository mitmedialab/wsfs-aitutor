from utils.jwt import decode_token, user_key
from database.models.user import ID
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from routes import roles


from fastapi import Depends, HTTPException, status, Request
from fastapi import Path as APIPath
from jose import ExpiredSignatureError, JWTError
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession
from dotenv import load_dotenv

import logging
from typing import Annotated

load_dotenv()

logger = logging.getLogger(__name__)

# A dependency for retrieving an (async) database session.
# This type alias is used to inject a database session into path operation functions.
DBSessionDependency = Annotated[AsyncSession, Depends(db.session_dependency)]

token_prefix = "Bearer "


def refused(request: Request, reason: str, detail: str) -> HTTPException:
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


async def get_user_from_token(request: Request):
    token = request.headers.get("Authorization")
    if token and token.startswith(token_prefix):
        token = token[len(token_prefix) :]

    if not token:
        raise refused(request, "no bearer token", "Not authenticated")

    failure: JWTError | None = None

    def remember(error: JWTError):
        nonlocal failure
        failure = error

    token_data = decode_token(token, on_exception=remember)
    if token_data is None:
        raise refused(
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

    user_id = token_data.get(user_key)
    if user_id is None:
        raise refused(request, "token carries no subject", "User not found")

    return ID(user_id)


# A dependency to extract the current user from the auth token.
# This type alias is used to inject the current user into path operation functions.
UserIDDependency = Annotated[ID, Depends(get_user_from_token)]


async def verify_platform_admin(user_id: UserIDDependency, db_session: DBSessionDependency):
    if not await roles.is_platform_admin(db_session, user_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User is not a platform admin",
        )
    return user_id


PlatformAdminIDDependency = Annotated[ID, Depends(verify_platform_admin)]
"""Running the platform: making courses and users, enrolling people."""


async def verify_admin_page_user(user_id: UserIDDependency, db_session: DBSessionDependency):
    if not await roles.may_use_admin(db_session, user_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User administers no course",
        )
    return user_id


CourseAdminIDDependency = Annotated[ID, Depends(verify_admin_page_user)]
"""A platform admin, or somebody who staffs a course. Only the gate: a route
that touches a course also asks `roles.require_course` (or `require_event`)
whether this user administers THAT one."""


async def authorize_workspace_access(
    workspace_id: Annotated[ID, APIPath()],
    user_id: UserIDDependency,
) -> ID:
    """Authorize the caller for the workspace named in the path.

    This is the `authorize` dependency `wsfs`'s router asks the host for:
    every one of its routes carries a `{workspace_id}` path parameter, and the
    package never decides who anybody is -- raising here is how we refuse.

    Access is a `WorkspaceSubscription` tying this user to this workspace, which
    is the same gate the rest of `/workspace` uses. A workspace being `shared`
    is not itself access: joining a shared workspace mints a subscription, and
    that subscription is what we look for.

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
    async with db.session() as session:
        subscription = (
            await session.exec(
                select(WorkspaceSubscription.id)
                .where(WorkspaceSubscription.workspace_id == workspace_id)
                .where(WorkspaceSubscription.user_id == user_id)
            )
        ).first()

    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this workspace, or it does not exist.",
        )

    return user_id


# A dependency that resolves to the current user only if they may reach the
# workspace named in the request path.
WorkspaceUserIDDependency = Annotated[ID, Depends(authorize_workspace_access)]
