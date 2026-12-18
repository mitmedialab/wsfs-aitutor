"""Guest links: somebody let into one workspace without an account
(`routes/workspace/guest_links.py`).

- the owner makes one where the activity allows it, and nobody else does;
- opening one without signing in makes a guest, signed in by the cookie every
  sign-in leaves, and lands them in the workspace; somebody signed in comes in
  as themselves, course or no course, and is never made a guest;
- revoking a link, or turning the activity's switch off, ends the access of
  everybody who came in by one; a new link replaces the old;
- a guest reaches nothing but the workspace they were invited to: every route
  the app has is tried.
"""

from __future__ import annotations

import asyncio
import dataclasses
import re
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi import status
from jose import jwt
from fastapi.routing import APIRoute, RouteContext, iter_route_contexts
from sqlmodel import select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import (
    CourseEvent,
    CourseEventSlug,
    CourseEventUserAccessBlock,
    WorkspaceConfig,
)
from database.models.file_system import StarterFile, StarterFileMetaData
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import mounts
from llms.tutor import models as tutor_models
from routes import dependencies, filesystems
from routes.__tests__.filesystems import created, someone, tables, work_of
from routes.auth import create_access_token, get_refresh_token, refresh_token_cookie_key
from routes.workspace import guest_links
from utils.base58 import decode_uuid, encode_uuid
from wsfs import backend as wsfs_backend
from wsfs import main as wsfs_main

ZOOM = {"ZOOM_VIDEO_SDK_KEY": "test-sdk-key", "ZOOM_VIDEO_SDK_SECRET": "test-sdk-secret-not-a-real-one"}
"""Made up: nothing is sent to Zoom."""


@pytest.fixture
async def browser(test_client: TestClient, test_session: TestSession):
    """The test client, with no cookie left over from another test or for
    the next one: each request here names its own."""
    await tables(test_session)
    await create_tables_for_models(test_session, StarterFile, StarterFileMetaData, *tutor_models.TABLES)
    test_client.cookies.clear()
    yield test_client
    test_client.cookies.clear()


class Session:
    """A sitting: a researcher's workspace in an activity that allows guest
    links, and a classmate's beside it in the same activity."""

    def __init__(self, course: Course, event: CourseEvent, slug: str, owner: User, owners, work: Workspace):
        self.course, self.event, self.slug = course, event, slug
        self.owner, self.owners, self.work = owner, owners, work


async def a_session(session: TestSession, *, guest_links_allowed: bool = True) -> Session:
    course = await Course(name=f"Study {uuid4().hex}", description="").create(session)
    event = await CourseEvent(
        name=f"Session {uuid4().hex[:8]}",
        course_id=course.id,
        description="Made-up tutor instructions, for the course's eyes only.",
        chat_endpoint="",
        workspace_config=WorkspaceConfig(guest_links=guest_links_allowed),
    ).create(session)
    slug = f"session-{uuid4().hex[:8]}"
    await CourseEventSlug(course_event_id=event.id, slug=slug).create(session)
    owner, owners = await someone(session, (course, "instructor"))
    work = await work_of(session, owner, event)
    return Session(course, event, slug, owner, owners, work)


async def make(client: TestClient, header, workspace: Workspace):
    return await client.post(
        "/workspace/guest-link", headers=header, json={"workspace_id": encode_uuid(workspace.id)}
    )


async def made(client: TestClient, header, workspace: Workspace) -> str:
    response = await make(client, header, workspace)
    assert response.status_code == status.HTTP_200_OK, response.text
    return response.json()["secret"]


async def redeem(client: TestClient, secret: str, headers: dict[str, str] | None = None):
    return await client.post("/workspace/guest-link/redeem", headers=headers or {}, json={"secret": secret})


def refresh_cookie(response) -> str | None:
    """The refresh cookie a response sets, if it sets one."""
    for line in response.headers.get_list("set-cookie"):
        match = re.match(rf"{refresh_token_cookie_key}=([^;]+)", line)
        if match:
            return match.group(1)
    return None


def carrying(cookie: str) -> dict[str, str]:
    return {"Cookie": f"{refresh_token_cookie_key}={cookie}"}


async def signed_in(client: TestClient, cookie: str) -> dict[str, str]:
    """The header a page holding this refresh cookie would send."""
    renewal = await client.get("/login/access_token", headers=carrying(cookie))
    assert renewal.status_code == status.HTTP_200_OK, renewal.text
    return {"Authorization": f"Bearer {renewal.json()['access_token']}"}


async def a_guest(client: TestClient, secret: str) -> tuple[UUID, str, dict[str, str]]:
    """Open the link with no sign-in: the guest's id, cookie and header."""
    redemption = await redeem(client, secret)
    assert redemption.status_code == status.HTTP_200_OK, redemption.text
    assert redemption.json()["guest"] is True
    cookie = refresh_cookie(redemption)
    assert cookie is not None
    header = await signed_in(client, cookie)
    info = await client.get("/user/info", headers=header)
    assert info.status_code == status.HTTP_200_OK, info.text
    return decode_uuid(info.json()["encoded_id"]), cookie, header


async def access(session: TestSession, user_id: UUID, workspace: Workspace):
    return await filesystems.access(session, user_id, workspace.id)


async def subscriptions(session: TestSession, workspace: Workspace) -> dict[UUID, bool]:
    rows = (
        await session.exec(
            select(WorkspaceSubscription.user_id, WorkspaceSubscription.by_guest_link).where(
                WorkspaceSubscription.workspace_id == workspace.id
            )
        )
    ).all()
    return {user_id: by_guest_link for user_id, by_guest_link in rows}


async def test_a_guest_link_lets_somebody_in_without_an_account(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)

    standing = await browser.get(
        "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert standing.json() == {"allowed": True, "exists": True}
    assert (
        await test_session.exec(select(Workspace.shared, Workspace.guest_link_hash).where(Workspace.id == sitting.work.id))
    ).one() == (True, guest_links.guest_link_hash(secret))

    redemption = await redeem(browser, secret)
    assert redemption.status_code == status.HTTP_200_OK, redemption.text
    assert redemption.json() == {
        "activity": sitting.slug,
        "owner": encode_uuid(sitting.owner.id),
        "workspace_id": encode_uuid(sitting.work.id),
        "guest": True,
    }
    cookie_line = next(line for line in redemption.headers.get_list("set-cookie") if line.startswith(refresh_token_cookie_key))
    assert "HttpOnly" in cookie_line and "Secure" in cookie_line

    cookie = refresh_cookie(redemption)
    assert cookie is not None
    guest = await signed_in(browser, cookie)
    info = (await browser.get("/user/info", headers=guest)).json()
    assert info["guest"] is True and info["email"].endswith("@guest.invalid")
    guest_id = decode_uuid(info["encoded_id"])
    row = (await test_session.exec(select(User.guest, User.platform_admin).where(User.id == guest_id))).one()
    assert row == (True, False)
    assert (await subscriptions(test_session, sitting.work))[guest_id] is True

    # Landed in the workspace, as the page opens it, and may write in it.
    landing = await browser.get(
        "/workspace/default/owner",
        headers=guest,
        params={"owner": encode_uuid(sitting.owner.id), "slug_or_course_event_id": sitting.slug},
    )
    assert landing.status_code == status.HTTP_200_OK, landing.text
    assert landing.json()["workspace_id"] == encode_uuid(sitting.work.id)
    at = f"/wsfs/workspaces/{sitting.work.id}"
    write_response = await browser.post(f"{at}/transactions", headers=guest, json=created(uuid4(), "board.md"))
    assert write_response.status_code == status.HTTP_200_OK, write_response.text
    assert await access(test_session, guest_id, sitting.work) == "write"

    # The call beside it: the link shared the workspace, so there is one.
    for name, value in ZOOM.items():
        monkeypatch.setenv(name, value)
    call = await browser.get("/call/token", headers=guest, params={"workspace": encode_uuid(sitting.work.id)})
    assert call.status_code == status.HTTP_200_OK, call.text
    assert call.json()["host"] is False

    # Signing out works as for anybody: the cookie is spent. And since
    # nothing signs a guest back in, their place in the workspace is freed.
    assert (await browser.post("/login/logout", headers=guest)).status_code == status.HTTP_200_OK
    assert (await browser.get("/login/access_token", headers=carrying(cookie))).status_code == 401
    assert guest_id not in await subscriptions(test_session, sitting.work)
    assert await access(test_session, guest_id, sitting.work) is None


async def test_a_signed_in_person_opens_a_guest_link_as_themselves(
    browser: TestClient, test_session: TestSession
):
    """Course or no course, and whether the page sent an access token or only
    has the cookie: nobody signed in is made a guest, or signed out."""
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    visitor, visitors = await someone(test_session)  # enrolled nowhere
    other, _ = await someone(test_session)
    users_before = len((await test_session.exec(select(User.id))).all())

    by_token = await redeem(browser, secret, visitors)
    assert by_token.status_code == status.HTTP_200_OK, by_token.text
    assert by_token.json()["guest"] is False
    assert refresh_cookie(by_token) is None
    assert (await subscriptions(test_session, sitting.work))[visitor.id] is True
    assert await access(test_session, visitor.id, sitting.work) == "write"
    # Come by the guest link, they are told what a guest is told.
    landing = await browser.get(
        "/workspace/default/owner",
        headers=visitors,
        params={"owner": encode_uuid(sitting.owner.id), "slug_or_course_event_id": sitting.slug},
    )
    assert (landing.json()["email"], landing.json()["course_event_description"]) == (None, "")

    by_cookie = await redeem(browser, secret, carrying(get_refresh_token(other.id, other.refresh_token_version)))
    assert by_cookie.json()["guest"] is False and refresh_cookie(by_cookie) is None
    assert await access(test_session, other.id, sitting.work) == "write"

    # Opening their own link changes nothing for its owner.
    own = await redeem(browser, secret, sitting.owners)
    assert own.status_code == status.HTTP_200_OK and own.json()["guest"] is False
    assert (await subscriptions(test_session, sitting.work))[sitting.owner.id] is False

    assert len((await test_session.exec(select(User.id))).all()) == users_before

    # A bad access token is refused rather than taken for nobody.
    stale = await redeem(browser, secret, {"Authorization": "Bearer not-a-token"})
    assert stale.status_code == status.HTTP_401_UNAUTHORIZED


async def test_a_revoked_guest_link_ends_the_guests_access(
    browser: TestClient, test_session: TestSession
):
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, cookie, guest = await a_guest(browser, secret)
    visitor, visitors = await someone(test_session)
    assert (await redeem(browser, secret, visitors)).status_code == status.HTTP_200_OK
    classmate, classmates = await someone(test_session, (sitting.course, "assistant"))
    join_response = await browser.post(
        "/workspace/subscribe", headers=classmates, json={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert join_response.status_code == status.HTTP_200_OK, join_response.text

    revocation = await browser.delete(
        "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert revocation.status_code == status.HTTP_204_NO_CONTENT, revocation.text

    # Everybody who came in by it is out, by every door; the course's own stay.
    assert await access(test_session, guest_id, sitting.work) is None
    assert await access(test_session, visitor.id, sitting.work) is None
    assert await access(test_session, classmate.id, sitting.work) == "write"
    assert set(await subscriptions(test_session, sitting.work)) == {sitting.owner.id, classmate.id}
    at = f"/wsfs/workspaces/{sitting.work.id}"
    assert (await browser.post(f"{at}/initialize", headers=guest, json={"outbox": []})).status_code == 403
    assert (
        await browser.get(
            "/workspace/default/owner",
            headers=guest,
            params={"owner": encode_uuid(sitting.owner.id), "slug_or_course_event_id": sitting.slug},
        )
    ).status_code == 403

    # The guest's sign-in is over; the visitor's, their own, is not.
    assert (await browser.get("/login/access_token", headers=carrying(cookie))).status_code == 401
    visitor_cookie = get_refresh_token(visitor.id, visitor.refresh_token_version)
    assert (await browser.get("/login/access_token", headers=carrying(visitor_cookie))).status_code == 200

    # The link opens nothing now, and nobody new is made by trying.
    users_before = len((await test_session.exec(select(User.id))).all())
    assert (await redeem(browser, secret)).status_code == status.HTTP_404_NOT_FOUND
    assert len((await test_session.exec(select(User.id))).all()) == users_before
    standing = await browser.get(
        "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert standing.json() == {"allowed": True, "exists": False}


async def test_a_new_guest_link_replaces_the_old_one(browser: TestClient, test_session: TestSession):
    """The old URL stops working; whoever came in by it stays, until the
    link is revoked."""
    sitting = await a_session(test_session)
    first = await made(browser, sitting.owners, sitting.work)
    guest_id, _, _ = await a_guest(browser, first)

    second = await made(browser, sitting.owners, sitting.work)

    assert first != second
    assert (await redeem(browser, first)).status_code == status.HTTP_404_NOT_FOUND
    assert (await redeem(browser, second)).status_code == status.HTTP_200_OK
    assert await access(test_session, guest_id, sitting.work) == "write"


async def test_turning_guest_links_off_ends_them_for_good(browser: TestClient, test_session: TestSession):
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, _, _ = await a_guest(browser, secret)

    async def configure(guest_links_allowed: bool):
        response = await browser.post(
            "/admin/workspace/config",
            headers=sitting.owners,
            json={
                "course_event_id": encode_uuid(sitting.event.id),
                "config": {"guest_links": guest_links_allowed},
            },
        )
        assert response.status_code == status.HTTP_200_OK, response.text

    await configure(False)
    assert await access(test_session, guest_id, sitting.work) is None
    assert (await make(browser, sitting.owners, sitting.work)).status_code == status.HTTP_403_FORBIDDEN

    # On again, the old link stays dead.
    await configure(True)
    assert (await redeem(browser, secret)).status_code == status.HTTP_404_NOT_FOUND
    assert await access(test_session, guest_id, sitting.work) is None


async def test_the_switch_holds_from_the_next_request(browser: TestClient, test_session: TestSession):
    """However the settings change, `access_to` reads the switch each time."""
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, _, _ = await a_guest(browser, secret)

    sitting.event.workspace_config = WorkspaceConfig(guest_links=False)
    test_session.add(sitting.event)
    await test_session.commit()
    assert await access(test_session, guest_id, sitting.work) is None
    assert (await redeem(browser, secret)).status_code == status.HTTP_403_FORBIDDEN


@pytest.mark.parametrize("lost_by", ["unenrolled", "blocked"])
async def test_a_guest_link_ends_with_its_owners_standing(
    browser: TestClient, test_session: TestSession, lost_by: str
):
    """The link lends the owner's place in the course: when the owner may no
    longer be in their work, nobody who came by their link may either. The
    owner may still turn the link off."""
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, _, guest = await a_guest(browser, secret)
    visitor, visitors = await someone(test_session)
    assert (await redeem(browser, secret, visitors)).status_code == status.HTTP_200_OK

    if lost_by == "unenrolled":
        enrollment = (
            await test_session.exec(
                select(CourseEnrollment).where(CourseEnrollment.user_id == sitting.owner.id)
            )
        ).one()
        await test_session.delete(enrollment)
        await test_session.commit()
    else:
        await CourseEventUserAccessBlock(course_event_id=sitting.event.id, user_id=sitting.owner.id).create(
            test_session
        )

    assert await access(test_session, sitting.owner.id, sitting.work) is None
    assert await access(test_session, guest_id, sitting.work) is None
    assert await access(test_session, visitor.id, sitting.work) is None
    at = f"/wsfs/workspaces/{sitting.work.id}"
    assert (await browser.post(f"{at}/initialize", headers=guest, json={"outbox": []})).status_code == 403
    assert (await redeem(browser, secret)).status_code == status.HTTP_403_FORBIDDEN

    revocation = await browser.delete(
        "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert revocation.status_code == status.HTTP_204_NO_CONTENT, revocation.text
    assert set(await subscriptions(test_session, sitting.work)) == {sitting.owner.id}
    assert (await redeem(browser, secret)).status_code == status.HTTP_404_NOT_FOUND


async def test_ending_or_replacing_a_guest_link_moves_the_call(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    """A signature names its session, so one kept after the link is gone
    names a session nobody else is in; and a guest's lasts the least Zoom
    allows."""
    for name, value in ZOOM.items():
        monkeypatch.setenv(name, value)
    sitting = await a_session(test_session)
    workspace = {"workspace": encode_uuid(sitting.work.id)}

    async def call(header) -> dict[str, Any]:
        response = await browser.get("/call/token", headers=header, params=workspace)
        assert response.status_code == status.HTTP_200_OK, response.text
        body = response.json()
        claims = jwt.decode(body["signature"], ZOOM["ZOOM_VIDEO_SDK_SECRET"], algorithms=["HS256"])
        assert claims["tpc"] == body["topic"]
        return {"topic": body["topic"], "lifetime": claims["exp"] - claims["iat"]}

    first = await made(browser, sitting.owners, sitting.work)
    _, _, guest = await a_guest(browser, first)
    _, classmates = await someone(test_session, (sitting.course, "assistant"))
    join_response = await browser.post(
        "/workspace/subscribe", headers=classmates, json={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert join_response.status_code == status.HTTP_200_OK, join_response.text
    guests_call, owners_call = await call(guest), await call(sitting.owners)
    assert guests_call["topic"] == owners_call["topic"] == (await call(classmates))["topic"]
    assert guests_call["topic"].startswith(encode_uuid(sitting.work.id) + "-")
    assert guests_call["lifetime"] == 30 * 60
    assert owners_call["lifetime"] == 2 * 60 * 60

    # A new link: those still allowed, the guest among them, move together.
    await made(browser, sitting.owners, sitting.work)
    new_call = await call(guest)
    assert new_call["topic"] != guests_call["topic"]
    assert (await call(sitting.owners))["topic"] == new_call["topic"]

    # Turned off: the guest is refused, and everybody else moves on again.
    revocation = await browser.delete(
        "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
    )
    assert revocation.status_code == status.HTTP_204_NO_CONTENT
    assert (await browser.get("/call/token", headers=guest, params=workspace)).status_code == 403
    after = await call(sitting.owners)
    assert after["topic"] == encode_uuid(sitting.work.id)
    assert (await call(classmates))["topic"] == after["topic"]
    assert after["topic"] not in {guests_call["topic"], new_call["topic"]}


class FakeStreams:
    """Just enough of a wsfs backend for `follow`: nothing to replay, and a
    heartbeat short enough for a test."""

    heartbeat_seconds = 0.02

    class database:
        @staticmethod
        @asynccontextmanager
        async def session():
            yield None

    class schema:
        class stream:
            @staticmethod
            async def since(session, workspace_id, after):
                return []


@pytest.mark.parametrize("busy", [False, True])
async def test_a_stream_ends_at_the_heartbeat_after_access_is_lost(busy: bool):
    """Idle or busy, the stream asks again once a heartbeat, and ends."""
    answers = iter([True, True, False])
    checks: list[bool] = []

    async def allowed() -> bool:
        checks.append(next(answers))
        return checks[-1]

    queue: asyncio.Queue = asyncio.Queue()

    async def keep_busy():
        position = 0
        while True:
            position += 1
            event = SimpleNamespace(payload=lambda position=position: {"position": position})
            await queue.put(SimpleNamespace(position=position, event=event))
            await asyncio.sleep(0.001)

    feeding = asyncio.create_task(keep_busy()) if busy else None
    try:
        chunks = await asyncio.wait_for(
            collected(wsfs_main.follow(FakeStreams, uuid4(), 0, queue, allowed)), timeout=5
        )
    finally:
        if feeding:
            feeding.cancel()
    assert checks == [True, True, False]
    assert chunks, "it streamed before it ended"


async def collected(stream) -> list[str]:
    return [chunk async for chunk in stream]


async def test_a_guests_stream_ends_when_their_link_is_turned_off(
    browser: TestClient, test_session: TestSession
):
    sitting = await a_session(test_session)
    _, _, guest = await a_guest(browser, await made(browser, sitting.owners, sitting.work))
    at = f"/wsfs/workspaces/{sitting.work.id}"
    initialize_response = await browser.post(f"{at}/initialize", headers=guest, json={"outbox": []})
    assert initialize_response.status_code == status.HTTP_200_OK, initialize_response.text
    token = initialize_response.json()["token"]

    from main import app

    quick = dataclasses.replace(wsfs_backend.get_backend(), heartbeat_seconds=0.05)
    app.dependency_overrides[wsfs_backend.backend_dependency] = lambda: quick
    streaming = asyncio.create_task(browser.get(f"{at}/stream", params={"token": token}))
    try:
        await asyncio.sleep(0.3)
        assert not streaming.done(), "the stream runs while the guest may be there"
        revocation = await browser.delete(
            "/workspace/guest-link", headers=sitting.owners, params={"workspace_id": encode_uuid(sitting.work.id)}
        )
        assert revocation.status_code == status.HTTP_204_NO_CONTENT
        stream_response = await asyncio.wait_for(streaming, timeout=5)
        assert stream_response.status_code == status.HTTP_200_OK
    finally:
        streaming.cancel()
        app.dependency_overrides.pop(wsfs_backend.backend_dependency, None)


async def test_turning_guest_links_off_is_one_change(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    """The switch and the links it ends go together, or not at all: a
    failure part way leaves the switch on and the links as they were."""
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, _, _ = await a_guest(browser, secret)
    event_id, work_id = sitting.event.id, sitting.work.id

    async def broken(session, course_event_id):
        await guest_links.revoke(session, [work_id])
        raise RuntimeError("made up: the database went away part way")

    monkeypatch.setattr(guest_links, "revoke_in_activity", broken)
    with pytest.raises(RuntimeError):
        await browser.post(
            "/admin/workspace/config",
            headers=sitting.owners,
            json={"course_event_id": encode_uuid(sitting.event.id), "config": {"guest_links": False}},
        )

    assert await filesystems.guest_links_allowed(test_session, event_id)
    assert await filesystems.access(test_session, guest_id, work_id) == "write"
    assert (await redeem(browser, secret)).status_code == status.HTTP_200_OK


async def test_only_the_owner_makes_a_guest_link_and_only_where_the_activity_allows(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    sitting = await a_session(test_session)
    _, classmates = await someone(test_session, (sitting.course, "student"))
    _, instructors = await someone(test_session, (sitting.course, "instructor"))
    _, admins = await someone(test_session, platform_admin=True)
    for who, header in (("classmate", classmates), ("instructor", instructors), ("platform admin", admins)):
        assert (who, (await make(browser, header, sitting.work)).status_code) == (who, 403)

    # A guest, though in the workspace, makes none.
    _, _, guest = await a_guest(browser, await made(browser, sitting.owners, sitting.work))
    assert (await make(browser, guest, sitting.work)).status_code == status.HTTP_403_FORBIDDEN
    assert (
        await browser.delete(
            "/workspace/guest-link", headers=guest, params={"workspace_id": encode_uuid(sitting.work.id)}
        )
    ).status_code == status.HTTP_403_FORBIDDEN

    # Nor does the owner where the activity doesn't allow them.
    closed = await a_session(test_session, guest_links_allowed=False)
    assert (await make(browser, closed.owners, closed.work)).status_code == status.HTTP_403_FORBIDDEN
    standing = await browser.get(
        "/workspace/guest-link", headers=closed.owners, params={"workspace_id": encode_uuid(closed.work.id)}
    )
    assert standing.json() == {"allowed": False, "exists": False}

    # Nor an agent signed in as the owner: a link is a credential of its own.
    agent = {"Authorization": f"Bearer {create_access_token(sitting.owner.id, agent=uuid4())}"}
    assert (await make(browser, agent, sitting.work)).status_code == status.HTTP_403_FORBIDDEN


async def test_a_guest_link_lets_in_so_many_and_no_more(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(guest_links, "MOST_GUESTS", 2)
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guests = [await a_guest(browser, secret) for _ in range(2)]
    users_before = len((await test_session.exec(select(User.id))).all())

    refusal = await redeem(browser, secret)

    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    assert len((await test_session.exec(select(User.id))).all()) == users_before

    # A guest who signs out frees their place.
    _, _, leaving = guests[0]
    assert (await browser.post("/login/logout", headers=leaving)).status_code == status.HTTP_200_OK
    assert (await redeem(browser, secret)).status_code == status.HTTP_200_OK


async def test_a_guest_cannot_be_enrolled_or_made_an_admin(browser: TestClient, test_session: TestSession):
    sitting = await a_session(test_session)
    guest_id, _, _ = await a_guest(browser, await made(browser, sitting.owners, sitting.work))
    _, admins = await someone(test_session, platform_admin=True)

    enrollment = await browser.post(
        "/admin/user/enroll",
        headers=admins,
        json={"user_id": encode_uuid(guest_id), "course_id": encode_uuid(sitting.course.id)},
    )
    guest_email = (await test_session.exec(select(User.email).where(User.id == guest_id))).one()
    promotion = await browser.post(
        "/admin/user/create", headers=admins, json={"email": guest_email, "platform_admin": True}
    )

    assert enrollment.status_code == status.HTTP_400_BAD_REQUEST
    assert (
        await test_session.exec(select(CourseEnrollment.id).where(CourseEnrollment.user_id == guest_id))
    ).first() is None
    assert promotion.status_code == status.HTTP_400_BAD_REQUEST
    test_session.expire_all()
    assert (await test_session.exec(select(User.platform_admin).where(User.id == guest_id))).one() is False


# -- a guest reaches nothing else -------------------------------------------------------

ADMIN_GATES = {dependencies.verify_platform_admin, dependencies.verify_admin_page_user}
WORKSPACE_GATES = {
    dependencies.authorize_workspace_access,
    dependencies.authorize_workspace_reach,
    dependencies.authorize_workspace_write,
}

NEEDS_NO_SIGN_IN = {
    ("GET", "/login/access_token"),
    ("GET", "/login/oidc"),
    ("GET", "/login/oidc/callback"),
    ("GET", "/login/microsoft"),
    ("GET", "/login/microsoft/callback"),
    ("GET", "/login/github"),
    ("GET", "/login/github/callback"),
    ("GET", "/login/providers"),
    ("POST", "/login/agent"),
    ("GET", "/lti/login"),
    ("POST", "/lti/login"),
    ("POST", "/lti/launch"),
    ("GET", "/lti/jwks.json"),
    ("GET", "/desmos/available"),
    ("GET", "/desmos.js"),
    ("GET", "/call/available"),
    ("GET", "/admin/workspace/config/schema"),
    ("GET", "/admin/course/tutor-config/schema"),
    ("POST", "/workspace/guest-link/redeem"),
}
"""Routes that ask nobody who they are: a guest is nobody special to them."""


def gates(route: RouteContext) -> set[Any]:
    """Every dependency a route runs, however deep."""

    def under(dependant) -> set[Any]:
        calls = set()
        for one in dependant.dependencies:
            calls.add(one.call)
            calls |= under(one)
        return calls

    return under(route.dependant)


def every_route() -> list[tuple[str, str, RouteContext]]:
    """Every method and path the app answers, as it includes its routers."""
    from main import app

    return sorted(
        ((method, route.path, route) for route in iter_route_contexts(app.routes)
         if isinstance(route.original_route, APIRoute) and route.path
         for method in route.methods or ()),
        key=lambda item: item[:2],
    )


async def test_a_guest_reaches_nothing_but_the_workspace_they_were_invited_to(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    """Every route the app has, asked by a guest: the admin pages and every
    file system's routes refuse outright; each other route is named here,
    with what it answers a guest. A route nobody has named fails this test,
    so a new one has to say what it does for a guest."""
    for name, value in ZOOM.items():
        monkeypatch.setenv(name, value)
    sitting = await a_session(test_session)
    secret = await made(browser, sitting.owners, sitting.work)
    guest_id, _, guest = await a_guest(browser, secret)
    invited = encode_uuid(sitting.work.id)

    # A classmate's shared workspace in the same activity, with a file in it.
    classmate, classmates = await someone(test_session, (sitting.course, "student"))
    theirs = await work_of(test_session, classmate, sitting.event)
    await theirs.share(test_session)
    entry = uuid4()
    write_response = await browser.post(
        f"/wsfs/workspaces/{theirs.id}/transactions", headers=classmates, json=created(entry, "notes.md")
    )
    assert write_response.status_code == status.HTTP_200_OK, write_response.text
    course_files = await filesystems.made(test_session, "course", course_id=sitting.course.id)
    activity = encode_uuid(sitting.event.id)

    async def ask(method: str, path: str, **options) -> int:
        return (await browser.request(method, path, headers=guest, **options)).status_code

    # What a guest may do: be in the workspace they were invited to.
    allowed = {
        ("GET", "/user/info"): await ask("GET", "/user/info"),
        ("GET", "/workspace/"): await ask("GET", "/workspace/", params={"workspace_id": invited}),
        ("POST", "/workspace/subscribe"): await ask("POST", "/workspace/subscribe", json={"workspace_id": invited}),
        ("GET", "/workspace/default/owner"): await ask(
            "GET",
            "/workspace/default/owner",
            params={"owner": encode_uuid(sitting.owner.id), "slug_or_course_event_id": sitting.slug},
        ),
        ("GET", "/workspace/subscribed"): await ask("GET", "/workspace/subscribed"),
        ("GET", "/call/token"): await ask("GET", "/call/token", params={"workspace": invited}),
        ("GET", "/collaboration/token"): await ask("GET", "/collaboration/token"),
        ("GET", "/course-event/all"): await ask("GET", "/course-event/all"),
    }
    assert allowed == {key: 200 for key in allowed}
    # Landing, a guest is not told who the owner is, nor the tutor's
    # instructions; somebody in the course joining by the ordinary link is.
    owners_workspace = {"owner": encode_uuid(sitting.owner.id), "slug_or_course_event_id": sitting.slug}
    landing = (await browser.get("/workspace/default/owner", headers=guest, params=owners_workspace)).json()
    assert (landing["email"], landing["course_event_description"]) == (None, "")
    join_response = (await browser.get("/workspace/default/owner", headers=classmates, params=owners_workspace)).json()
    assert join_response["email"] == sitting.owner.email
    assert join_response["course_event_description"] == "Made-up tutor instructions, for the course's eyes only."
    listing = (await browser.get("/workspace/subscribed", headers=guest)).json()["byCourse"]
    assert [[one["owner_encoded_id"] for one in workspaces] for workspaces in listing.values()] == [
        [encode_uuid(sitting.owner.id)]
    ]
    assert (await browser.get("/course-event/all", headers=guest)).json()["courses"] == []

    # What a guest is refused, route by route.
    refused = {
        ("GET", "/course-event/description"): await ask(
            "GET", "/course-event/description", params={"course_event_id": activity}
        ),
        ("GET", "/workspace/default"): await ask(
            "GET", "/workspace/default", params={"slug_or_course_event_id": sitting.slug}
        ),
        ("POST", "/workspace/create"): await ask(
            "POST", "/workspace/create", json={"course_event_id": activity, "name": "mine"}
        ),
        ("POST", "/workspace/share"): await ask("POST", "/workspace/share", json={"workspace_id": invited}),
        ("POST", "/workspace/set-readonly"): await ask(
            "POST", "/workspace/set-readonly", json={"workspace_id": invited, "readonly": False}
        ),
        ("GET", "/workspace/guest-link"): await ask("GET", "/workspace/guest-link", params={"workspace_id": invited}),
        ("POST", "/workspace/guest-link"): await ask("POST", "/workspace/guest-link", json={"workspace_id": invited}),
        ("DELETE", "/workspace/guest-link"): await ask(
            "DELETE", "/workspace/guest-link", params={"workspace_id": invited}
        ),
        ("GET", "/workspace/files"): max(
            [
                await ask("GET", "/workspace/files", params={"kind": "course", "activity": sitting.slug}),
                await ask("GET", "/workspace/files", params={"kind": "activity", "activity": sitting.slug}),
                await ask("GET", "/workspace/files", params={"kind": "memory", "activity": sitting.slug}),
                await ask(
                    "GET",
                    "/workspace/files",
                    params={"kind": "tutor", "activity": sitting.slug, "user": encode_uuid(sitting.owner.id)},
                ),
            ],
            key=lambda code: code != 403,
        ),
        ("GET", "/collaboration/rooms/{room}"): await ask("GET", f"/collaboration/rooms/{entry}"),
        ("POST", "/collaboration/rooms"): await ask(
            "POST", "/collaboration/rooms", json={"room": str(entry), "update": ""}
        ),
        ("POST", "/collaboration/rooms/watch"): await ask(
            "POST", "/collaboration/rooms/watch", json={"rooms": {str(entry): None}}
        ),
    }
    # The classmate's shared workspace, by every way a page joins one.
    refused_elsewhere = {
        "join it": await ask("POST", "/workspace/subscribe", json={"workspace_id": encode_uuid(theirs.id)}),
        "open it by owner": await ask(
            "GET",
            "/workspace/default/owner",
            params={"owner": encode_uuid(classmate.id), "slug_or_course_event_id": sitting.slug},
        ),
        "read it": await ask("GET", "/workspace/", params={"workspace_id": encode_uuid(theirs.id)}),
        "its call": await ask("GET", "/call/token", params={"workspace": encode_uuid(theirs.id)}),
        "its rooms": await ask("GET", "/collaboration/token", params={"room": str(entry)}),
    }
    assert refused == {key: 403 for key in refused}
    assert refused_elsewhere == {key: 403 for key in refused_elsewhere}
    # The event stream asks for a single-use token, which only `initialize`
    # hands out, behind the workspace's gate.
    stream = ("GET", "/wsfs/workspaces/{workspace_id}/stream")
    refused[stream] = await ask("GET", f"/wsfs/workspaces/{theirs.id}/stream", params={"token": "made-up"})
    assert refused[stream] == 401

    # Every admin route, and every file system route on anything but theirs.
    statuses: dict[tuple[str, str], int] = {}
    named = set(allowed) | set(refused) | NEEDS_NO_SIGN_IN | {("POST", "/login/logout")}
    unnamed = []
    for method, path, route in every_route():
        if (method, path) in named:
            continue
        route_gates = gates(route)
        if route_gates & ADMIN_GATES:
            at = re.sub(r"\{[^}]+\}", str(uuid4()), path)
        elif route_gates & WORKSPACE_GATES:
            at = path.replace("{workspace_id}", str(theirs.id))
            at = re.sub(r"\{[^}]+\}", str(uuid4()), at)
        else:
            unnamed.append((method, path))
            continue
        request_options = {"json": {}} if method in ("POST", "PUT", "PATCH") else {}
        statuses[(method, path)] = await ask(method, at, **request_options)
    assert unnamed == [], "say what these answer a guest"
    assert len(statuses) > 30
    assert statuses == {key: 403 for key in statuses}
    for gated in (f"/wsfs/workspaces/{course_files}/initialize",):
        assert await ask("POST", gated, json={"outbox": []}) == 403

    # The tutor answering the guest reads none of the course's folders, and
    # keeps no notes or memory on them: those are for people in the course.
    assert await mounts.mounts_for(test_session, guest_id, sitting.work.id) == []

    # Signing out, last.
    assert await ask("POST", "/login/logout") == 200
