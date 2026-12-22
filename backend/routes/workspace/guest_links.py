"""Guest links: letting somebody into one workspace without an account.

A workspace is ordinarily shared with its COURSE: whoever joins by its link
must be enrolled there (`/workspace/subscribe`). A guest link is the other
way in, for an activity whose staff allow it (`WorkspaceConfig.guest_links`):
a researcher invites somebody in for a session -- a whiteboard, the files, a
call -- without asking them for an email.

THE OWNER MAKES ONE, and only the owner: `POST /workspace/guest-link` answers
a random secret (32 bytes), which the page puts in a URL. Only its SHA-256 is
kept (`Workspace.guest_link_hash`), so the owner can see that a link exists
but not read it back; making another replaces it, and the old URL stops
working. Making one also shares the workspace, as opening the Share panel
does, so a call in it has somebody to talk to.

OPENING ONE (`POST /workspace/guest-link/redeem`) lets the opener in:

- signed in, as themselves, whether or not they are in the course: the link
  is the permission;
- not signed in, as a new GUEST: an account with a made-up address that
  cannot receive mail (`guest-<hex>@guest.invalid`, as LTI makes
  `lti-…@lti.invalid`), signed in with the same cookie every sign-in leaves.
  So every write a guest makes carries a real user id, as anybody's does.

Either way the subscription remembers it came by a guest link
(`WorkspaceSubscription.by_guest_link`), which is what lets
`routes/filesystems.access_to` let them in without an enrollment, and nothing
else does. A guest is enrolled nowhere, so every other door refuses them: other
workspaces, course lists, the admin pages, sharing, making a workspace of
their own (`test_a_guest_reaches_nothing_but_the_workspace_they_were_invited_to`).

A LINK LENDS ITS OWNER'S STANDING. `access_to` lets a guest-link subscriber
in only while the owner may still be in the workspace, so taking the owner
out of the course, or blocking them, ends their link's guests at once. The
owner may still revoke it (`DELETE` asks only that they own the workspace).

REVOKING (`DELETE`) deletes every subscription the link made, and ends the
sessions of guests left with nowhere to be: their refresh tokens stop working
(`users.refresh_token_version`). Turning the activity's switch off does the
same to every link in it (`revoke_in_activity`), in the same transaction,
and `access_to` stops counting guest-link subscriptions there from the next
request. A guest signing out gives up their guest-link subscriptions too
(`routes/auth.logout`), since nothing can sign them in again.

LIMITS. `MOST_GUESTS` is the only limit on how many accounts a link makes:
there is no rate limit by address or time. Guest accounts are never deleted,
nor what they wrote: the sessions they took part in are research data.
"""

from __future__ import annotations

import hashlib
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel
from sqlalchemy import delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course_activity import ActivitySlug
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.associations import ID, get_id
from routes import filesystems
from routes.auth import refresh_token_cookie_key, set_refresh_token_cookie, user_id_in_token_key, version_in_token_key
from routes.dependencies import (
    DBSessionDependency,
    UserIDDependency,
    get_token_claims,
    get_user_from_token,
    refuse_agent_sessions,
)
from utils.base58 import decode_uuid, encode_uuid
from utils.jwt import decode_token

router = APIRouter(prefix="/workspace")

SECRET_BYTES = 32
"""How much randomness a guest link's secret carries."""

MOST_GUESTS = 30
"""How many people may be in one workspace by guest link at once before
opening it is refused: each opening without an account makes one, and a
leaked link should not be a way to make accounts without end. Revoking the
link, or a guest signing out, frees places."""

GUEST_DOMAIN = "guest.invalid"
"""Guests' made-up addresses end `@guest.invalid`: `.invalid` is reserved,
so none of them can ever receive mail or be anybody's real address."""


def guest_link_hash(secret: str) -> str:
    """What is kept of a guest link's secret, and what one is found by."""
    return hashlib.sha256(secret.encode()).hexdigest()


def guest_email() -> str:
    """A new guest's address: random, and unable to receive mail."""
    return f"guest-{secrets.token_hex(12)}@{GUEST_DOMAIN}"


class GuestLinkWorkspace(BaseModel):
    workspace_id: str
    """The workspace's encoded id."""


class GuestLinkStanding(BaseModel):
    """Whether the owner may make a guest link here, and whether one is live."""

    allowed: bool
    """The activity allows guest links (`WorkspaceConfig.guest_links`), and
    the caller is no guest."""
    exists: bool
    """A guest link is live. It can't be read back: make a new one."""


class GuestLinkSecret(BaseModel):
    secret: str
    """Goes in the link's URL, and is never shown again."""


class GuestLinkLanding(BaseModel):
    """Where somebody who opened a guest link lands:
    `/app/?activity=<activity>&user=<owner>`."""

    activity: str
    """The activity's slug, or its encoded id if it has none."""
    owner: str
    """The workspace owner's encoded id."""
    workspace_id: str
    """The workspace's encoded id."""
    guest: bool
    """Whether opening it made a new guest, now signed in on this browser."""


async def _require_own_workspace(
    session: AsyncSession, user_id: ID, workspace_id: str, *, lock: bool = False, in_it: bool = True
) -> Workspace:
    """The caller's own `work` workspace, which (with `in_it`) they may still
    be in. 404 for none; 400 for another kind; 403 for somebody else's, or
    one whose course no longer lets its owner in. Without `in_it`, owning it
    is enough: an owner taken out of the course may still turn off the link
    they made."""
    query = select(Workspace).where(Workspace.id == decode_uuid(workspace_id))
    workspace = (await session.exec(query.with_for_update() if lock else query)).one_or_none()
    if workspace is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Workspace not found.")
    if workspace.kind != "work":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"A {workspace.kind} workspace is opened by course role, not shared or joined.",
        )
    if workspace.user_id != user_id or (
        in_it and await filesystems.access_to(session, user_id, workspace) is None
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only this workspace's owner may manage its guest link.",
        )
    return workspace


async def _is_guest(session: AsyncSession, user_id: ID) -> bool:
    return bool((await session.exec(select(User.guest).where(User.id == user_id))).one_or_none())


@router.get("/guest-link", operation_id="workspace.guest_link.get")
async def get_guest_link_standing(
    workspace_id: str, db_session: DBSessionDependency, user_id: UserIDDependency
) -> GuestLinkStanding:
    """Whether the owner may make a guest link for this workspace, and
    whether one is live. Its owner only (403)."""
    workspace = await _require_own_workspace(db_session, user_id, workspace_id)
    assert workspace.activity_id is not None
    is_allowed = await filesystems.are_guest_links_allowed(db_session, workspace.activity_id)
    return GuestLinkStanding(
        allowed=is_allowed and not await _is_guest(db_session, user_id),
        exists=is_allowed and workspace.guest_link_hash is not None,
    )


@router.post(
    "/guest-link",
    operation_id="workspace.guest_link.make",
    dependencies=[Depends(refuse_agent_sessions)],
)
async def make_guest_link(
    request: GuestLinkWorkspace, db_session: DBSessionDependency, user_id: UserIDDependency
) -> GuestLinkSecret:
    """A new guest link for the caller's own workspace, replacing any it had:
    the old URL stops working, though whoever came in by it stays. Shares
    the workspace too.

    403 unless the caller owns it and is no guest, and its activity allows
    guest links. Refused to an agent's session, since a link is a
    credential of its own (`refuse_agent_sessions`)."""
    workspace = await _require_own_workspace(db_session, user_id, request.workspace_id, lock=True)
    assert workspace.activity_id is not None
    if await _is_guest(db_session, user_id):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="A guest can't make guest links.")
    if not await filesystems.are_guest_links_allowed(db_session, workspace.activity_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="This activity doesn't allow guest links."
        )
    secret = secrets.token_urlsafe(SECRET_BYTES)
    workspace.guest_link_hash = guest_link_hash(secret)
    workspace.shared = True
    db_session.add(workspace)
    await db_session.commit()
    return GuestLinkSecret(secret=secret)


@router.delete(
    "/guest-link", operation_id="workspace.guest_link.revoke", status_code=status.HTTP_204_NO_CONTENT
)
async def revoke_guest_link(
    workspace_id: str, db_session: DBSessionDependency, user_id: UserIDDependency
) -> None:
    """End this workspace's guest link, and the access of everybody who came
    in by one. Harmless when there is none. Its owner only (403), whether or
    not they may still be in it."""
    workspace = await _require_own_workspace(db_session, user_id, workspace_id, in_it=False)
    await revoke(db_session, [workspace.id])
    await db_session.commit()


async def revoke(session: AsyncSession, workspace_ids: list[ID]) -> None:
    """End these workspaces' guest links: forget the links, delete every
    subscription one made, and end the sessions of guests left in no
    workspace at all. The caller commits, with whatever else goes with it."""
    if not workspace_ids:
        return
    # Taken in turn with a redemption, which holds the same rows.
    await session.exec(
        select(Workspace.id).where(col(Workspace.id).in_(workspace_ids)).with_for_update()
    )
    await session.execute(
        update(Workspace).where(col(Workspace.id).in_(workspace_ids)).values(guest_link_hash=None)
    )
    guest_link_users = (
        await session.execute(
            delete(WorkspaceSubscription)
            .where(col(WorkspaceSubscription.workspace_id).in_(workspace_ids))
            .where(col(WorkspaceSubscription.by_guest_link))
            .returning(col(WorkspaceSubscription.user_id))
        )
    ).scalars().all()
    if guest_link_users:
        remaining_subscription = (
            select(WorkspaceSubscription.id)
            .where(WorkspaceSubscription.user_id == User.id)
            .correlate(User)
        )
        await session.execute(
            update(User)
            .where(col(User.id).in_(set(guest_link_users)))
            .where(col(User.guest))
            .where(~remaining_subscription.exists())
            .values(refresh_token_version=User.refresh_token_version + 1)
        )


async def revoke_in_activity(session: AsyncSession, activity_id: ID) -> None:
    """`revoke` every guest link in an activity: what turning its switch
    off does. The caller commits."""
    workspace_ids = (
        await session.exec(
            select(Workspace.id)
            .where(Workspace.kind == "work")
            .where(Workspace.activity_id == activity_id)
        )
    ).all()
    await revoke(session, list(workspace_ids))


async def _caller(request: Request, session: AsyncSession) -> ID | None:
    """Who is opening a link: the access token's person if one is sent (a
    bad one is a 401, so the page renews and asks again), else the refresh
    cookie's if it still stands, else nobody.

    THE COOKIE COUNTS, so somebody signed in whose page could not get an
    access token just then is not quietly turned into a guest, and their
    sign-in replaced with one."""
    if request.headers.get("Authorization"):
        return await get_user_from_token(request, await get_token_claims(request))
    cookie = request.cookies.get(refresh_token_cookie_key)
    claims = decode_token(cookie) if cookie else None
    if claims is None:
        return None
    try:
        user_id = ID(claims[user_id_in_token_key])
        version = int(claims[version_in_token_key])
    except (KeyError, ValueError, TypeError):
        return None
    user = await session.get(User, user_id)
    return user_id if user is not None and user.refresh_token_version == version else None


@router.post("/guest-link/redeem", operation_id="workspace.guest_link.redeem")
async def redeem_guest_link(
    body: GuestLinkSecret,
    request: Request,
    response: Response,
    db_session: DBSessionDependency,
) -> GuestLinkLanding:
    """Open a guest link: let the opener into its workspace, as themselves if
    signed in, else as a new guest signed in by the refresh cookie this
    sets. The answer says where to land. See the module's docstring.

    404 for a link revoked, replaced or never made; 403 when its activity no
    longer allows guest links, its owner can no longer open the workspace,
    or it has let in `MOST_GUESTS` already. Nobody is made a guest before
    the link is known to be good."""
    workspace = (
        await db_session.exec(
            select(Workspace)
            .where(Workspace.guest_link_hash == guest_link_hash(body.secret))
            .with_for_update()
        )
    ).one_or_none()
    if workspace is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="This guest link has been turned off, or replaced by a newer one.",
        )
    assert workspace.activity_id is not None and workspace.user_id is not None
    workspace_id, owner_id, activity_id = workspace.id, workspace.user_id, workspace.activity_id
    if not await filesystems.are_guest_links_allowed(db_session, activity_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="This activity no longer allows guest links."
        )
    if await filesystems.access_to(db_session, owner_id, workspace) is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="This workspace can't be opened just now."
        )

    user_id = await _caller(request, db_session)
    subscription_id = (
        None
        if user_id is None
        else (
            await db_session.exec(
                select(WorkspaceSubscription.id)
                .where(WorkspaceSubscription.workspace_id == workspace_id)
                .where(WorkspaceSubscription.user_id == user_id)
            )
        ).first()
    )
    is_new_guest = user_id is None
    if user_id != owner_id and subscription_id is None:
        guest_count = (
            await db_session.exec(
                select(func.count())
                .select_from(WorkspaceSubscription)
                .where(WorkspaceSubscription.workspace_id == workspace_id)
                .where(col(WorkspaceSubscription.by_guest_link))
            )
        ).one()
        if guest_count >= MOST_GUESTS:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="This guest link has let in as many people as it may. Ask for a new one.",
            )
        if user_id is None:
            guest = User(email=guest_email(), guest=True)
            db_session.add(guest)
            await db_session.flush()
            user_id = guest.id
            set_refresh_token_cookie(response, guest.id, guest.refresh_token_version)
        # ON CONFLICT: `/workspace/subscribe` does not take this row lock, so
        # a join racing the redeem would otherwise meet the unique index
        # (migration 0002) as a 500. Whichever landed first is the way in.
        await db_session.exec(  # type: ignore[call-overload]
            insert(WorkspaceSubscription)
            .values(id=get_id(), user_id=user_id, workspace_id=workspace_id, by_guest_link=True)
            .on_conflict_do_nothing(index_elements=["workspace_id", "user_id"])
        )
    await db_session.commit()

    slug = (
        await db_session.exec(
            select(ActivitySlug.slug).where(ActivitySlug.activity_id == activity_id)
        )
    ).first()
    return GuestLinkLanding(
        activity=slug or encode_uuid(activity_id),
        owner=encode_uuid(owner_id),
        workspace_id=encode_uuid(workspace_id),
        guest=is_new_guest,
    )
