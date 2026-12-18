"""A video call beside a shared workspace, carried by Zoom's Video SDK.

OPTIONAL, like Desmos: a deployment turns it on by setting
`ZOOM_VIDEO_SDK_KEY` and `ZOOM_VIDEO_SDK_SECRET` (a Video SDK app's
credentials, from Zoom's developer site). Without both, `/call/available`
says no, the workspace shows no Call button, and `/call/token` answers 404.

THE SIGNATURE IS MADE HERE, never in the browser. The Video SDK joins a session
with a JWT signed by the SDK secret, and a page that could sign one would have
to hold the secret.

THE SERVER DECIDES WHAT THE TOKEN SAYS. The session is the workspace's own
(`topic`: its encoded id), so one token cannot open another workspace's call.
While a guest link is live the topic also carries a digest of it, so
turning the link off or making a new one moves everybody still allowed to a
new session, and a signature handed out before names one nobody is in. A
guest's signature is good for the shortest time Zoom allows. Only somebody
who may be in the workspace (`routes/filesystems.access_to`: subscribed, and in
its course or let in by its guest link) may have one, and only once it is
shared, since a call in a workspace only its owner can open would have nobody
to talk to. Its owner joins as host (`role_type` 1). Everyone else joins as a
participant (0), which Zoom lets in before the host arrives.

NOTHING ABOUT THE PERSON GOES TO ZOOM IN THE TOKEN: no email, no user id. The
name shown in the call is the one they type when they join.

A SIGNATURE IS CHECKED WHEN JOINING, NOT DURING THE CALL. Somebody already in
the call when they lose the workspace stays in that session until they
leave; what changes is that they cannot join again.
"""

from __future__ import annotations

import hashlib
import os
import time

from fastapi import APIRouter, HTTPException, status
from jose import jwt
from pydantic import BaseModel
from sqlmodel import col, select

from database.models.user import User
from database.models.workspace import Workspace
from routes import filesystems
from routes.dependencies import DBSessionDependency, UserIDDependency
from utils.base58 import decode_uuid, encode_uuid

router = APIRouter(prefix="/call")

LIFETIME_SECONDS = 2 * 60 * 60
"""How long a signature lets somebody join for: two hours. Zoom accepts from
30 minutes to 48 hours. It bounds when a session can be joined, not how long
a joined call lasts."""

GUEST_LIFETIME_SECONDS = 30 * 60
"""How long a guest's signature lets them join for: the shortest Zoom
accepts, so one kept after their link is turned off soon names nothing."""

SKEW_SECONDS = 30
"""Issued this far in the past, so a Zoom clock a little behind ours does not
see a token from the future (Zoom's own samples do the same)."""

HOST = 1
"""Zoom's `role_type` for the session's host: the workspace's owner."""
PARTICIPANT = 0
"""Zoom's `role_type` for everybody else."""


def _credentials() -> tuple[str, str] | None:
    """The Video SDK key and secret, or None unless both are set."""
    key = os.environ.get("ZOOM_VIDEO_SDK_KEY") or None
    secret = os.environ.get("ZOOM_VIDEO_SDK_SECRET") or None
    return (key, secret) if key and secret else None


def signature(
    key: str, secret: str, topic: str, role: int, issued_at: int, lifetime: int = LIFETIME_SECONDS
) -> str:
    """A Video SDK JWT for joining `topic` as `role`, for `lifetime` seconds.

    Only the fields Zoom requires. The optional ones (recording, regions,
    `user_key`, `session_key`) are left to Zoom's defaults.
    """
    iat = issued_at - SKEW_SECONDS
    return jwt.encode(
        {
            "app_key": key,
            "tpc": topic,
            "role_type": role,
            "version": 1,
            "iat": iat,
            "exp": iat + lifetime,
        },
        secret,
        algorithm="HS256",
    )


def topic(workspace: Workspace) -> str:
    """The workspace's call session: its encoded id, and while a guest link
    is live a digest of that link, so ending or replacing the link starts a
    session that signatures made before cannot name. The digest is of the
    stored hash, and short: it tells nobody anything about the link."""
    encoded_id = encode_uuid(workspace.id)
    if workspace.guest_link_hash is None:
        return encoded_id
    digest = hashlib.sha256(f"call:{workspace.guest_link_hash}".encode()).hexdigest()[:16]
    return f"{encoded_id}-{digest}"


class CallAvailable(BaseModel):
    available: bool


class CallToken(BaseModel):
    topic: str
    """The session's name, which the browser joins with."""
    signature: str
    host: bool
    """Whether this person joins as the session's host: the workspace's owner."""


@router.get("/available", operation_id="call.available")
async def check_call_availability() -> CallAvailable:
    """Whether calls are configured, so the workspace can offer one or not."""
    return CallAvailable(available=_credentials() is not None)


@router.get("/token", operation_id="call.token")
async def get_call_token(
    workspace: str, user_id: UserIDDependency, db_session: DBSessionDependency
) -> CallToken:
    """What the browser needs to join the call of `workspace` (its encoded id).

    404 when calls are not configured. 403 unless the caller may be in the
    workspace (an id that does not decode counts as not), and 403 if it is
    not shared yet.
    """
    credentials = _credentials()
    if credentials is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Calls are not configured: set ZOOM_VIDEO_SDK_KEY and ZOOM_VIDEO_SDK_SECRET.",
        )
    try:
        workspace_id = decode_uuid(workspace)
    except Exception:  # noqa: BLE001 -- not an id is the same as not yours
        workspace_id = None
    workspace_row = None
    if workspace_id is not None:
        workspace_row = (
            await db_session.exec(select(Workspace).where(col(Workspace.id) == workspace_id))
        ).one_or_none()
    if (
        workspace_row is None
        or workspace_row.kind != "work"
        or await filesystems.access_to(db_session, user_id, workspace_row) is None
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You are not in this workspace, or it does not exist.",
        )
    owner, is_shared = workspace_row.user_id, workspace_row.shared
    if not is_shared:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a shared workspace has a call. Share it first.",
        )
    host = owner == user_id
    is_guest = bool((await db_session.exec(select(User.guest).where(User.id == user_id))).one_or_none())
    key, secret = credentials
    # Spelled the one way this server spells it, whatever spelling was asked
    # with, so everybody in the workspace lands in the same session.
    session_name = topic(workspace_row)
    return CallToken(
        topic=session_name,
        signature=signature(
            key,
            secret,
            session_name,
            HOST if host else PARTICIPANT,
            int(time.time()),
            GUEST_LIFETIME_SECONDS if is_guest else LIFETIME_SECONDS,
        ),
        host=host,
    )
