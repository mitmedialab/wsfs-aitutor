"""A video call beside a shared workspace, carried by Zoom's Video SDK.

OPTIONAL, like Desmos: a deployment turns it on by setting
`ZOOM_VIDEO_SDK_KEY` and `ZOOM_VIDEO_SDK_SECRET` (a Video SDK app's
credentials, from Zoom's developer site). Without both, `/call/available`
says no, the workspace shows no Call button, and `/call/token` answers 404.

THE SIGNATURE IS MADE HERE, never in the browser. The Video SDK joins a session
with a JWT signed by the SDK secret, and a page that could sign one would have
to hold the secret.

THE SERVER DECIDES WHAT THE TOKEN SAYS. The session is the workspace's own (its
encoded id), so one token cannot open another workspace's call. Only somebody
subscribed to the workspace may have one, and only once it is shared, since a
call in a workspace only its owner can open would have nobody to talk to. Its
owner joins as host (`role_type` 1). Everyone else joins as a participant (0),
which Zoom lets in before the host arrives.

NOTHING ABOUT THE PERSON GOES TO ZOOM IN THE TOKEN: no email, no user id. The
name shown in the call is the one they type when they join.
"""

from __future__ import annotations

import os
import time

from fastapi import APIRouter, HTTPException, status
from jose import jwt
from pydantic import BaseModel
from sqlmodel import col, select

from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from routes.dependencies import DBSessionDependency, UserIDDependency
from utils.base58 import decode_uuid, encode_uuid

router = APIRouter(prefix="/call")

LIFETIME_SECONDS = 2 * 60 * 60
"""How long a signature lets somebody join for: two hours. Zoom accepts from
30 minutes to 48 hours. It bounds when a session can be joined, not how long
a joined call lasts."""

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


def signature(key: str, secret: str, topic: str, role: int, issued: int) -> str:
    """A Video SDK JWT for joining `topic` as `role`.

    Only the fields Zoom requires. The optional ones (recording, regions,
    `user_key`, `session_key`) are left to Zoom's defaults.
    """
    iat = issued - SKEW_SECONDS
    return jwt.encode(
        {
            "app_key": key,
            "tpc": topic,
            "role_type": role,
            "version": 1,
            "iat": iat,
            "exp": iat + LIFETIME_SECONDS,
        },
        secret,
        algorithm="HS256",
    )


class CallAvailable(BaseModel):
    available: bool


class CallToken(BaseModel):
    topic: str
    """The session's name, which the browser joins with."""
    signature: str
    host: bool
    """Whether this person joins as the session's host: the workspace's owner."""


@router.get("/available", operation_id="call.available")
async def call_available() -> CallAvailable:
    """Whether calls are configured, so the workspace can offer one or not."""
    return CallAvailable(available=_credentials() is not None)


@router.get("/token", operation_id="call.token")
async def call_token(
    workspace: str, user_id: UserIDDependency, db_session: DBSessionDependency
) -> CallToken:
    """What the browser needs to join the call of `workspace` (its encoded id).

    404 when calls are not configured. 403 unless the caller is subscribed
    to the workspace (an id that does not decode counts as not), and 403 if
    it is not shared yet.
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
    found = None
    if workspace_id is not None:
        found = (
            await db_session.exec(
                select(Workspace.user_id, Workspace.shared)
                .join(
                    WorkspaceSubscription,
                    col(WorkspaceSubscription.workspace_id) == col(Workspace.id),
                )
                .where(col(Workspace.id) == workspace_id)
                .where(col(WorkspaceSubscription.user_id) == user_id)
            )
        ).first()
    if found is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You are not in this workspace, or it does not exist.",
        )
    owner, shared = found
    if not shared:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a shared workspace has a call. Share it first.",
        )
    host = owner == user_id
    key, secret = credentials
    # Spelled the one way this server spells it, whatever spelling was asked
    # with, so everybody in the workspace lands in the same session.
    topic = encode_uuid(workspace_id)
    return CallToken(
        topic=topic,
        signature=signature(key, secret, topic, HOST if host else PARTICIPANT, int(time.time())),
        host=host,
    )
