"""LTI 1.3, through the routes: login, launch, landing, the tool's key, and
the admin routes. The platform is `MockPlatform`, in memory; nothing leaves
the test.

The test client is shared by the whole session and keeps cookies, so each
test clears them, and sends the state cookie itself: it is `Secure`, which
the client will not send to `http://test` on its own.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import status
from sqlmodel import col, select

import routes.lti
from conftest import (
    TestAdmin,
    TestAdminHeader,
    TestClient,
    TestCourse,
    TestCourseEvent,
    TestSession,
    TestStudent,
    TestStudentHeader,
)
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent, CourseEventSlug
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models
from lti.__tests__.mock_platform import (
    DROP,
    INSTRUCTOR,
    LEARNER,
    TEACHING_ASSISTANT,
    MockPlatform,
    claim,
)
from lti.keys import new_private_pem, public_jwk
from lti.launch import Refused
from lti.people import enroll
from lti.models import TABLES, LtiContext, LtiDeployment, LtiLaunch, LtiPerson, LtiPlatform
from routes.workspace.guest_links import guest_email
from utils.base58 import encode_uuid
from utils.time import now

TOOL = "https://tool.example.org"


@pytest.fixture
async def lti(test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    await create_tables_for_models(
        test_session, User, Course, CourseEvent, CourseEventSlug, CourseEnrollment, *TABLES
    )
    test_client.cookies.clear()
    monkeypatch.setenv("LTI_TOOL_URL", TOOL)
    platform = MockPlatform()
    monkeypatch.setattr(routes.lti, "platform_keys", platform.keys())
    return platform


async def _register(session: TestSession, platform: MockPlatform, trust_email: bool = False) -> LtiPlatform:
    row = LtiPlatform(
        name="Example LMS",
        issuer=platform.issuer,
        client_id=platform.client_id,
        auth_url=platform.auth_url,
        jwks_url=platform.jwks_url,
        trust_email=trust_email,
    )
    session.add(row)
    await session.flush()
    session.add(LtiDeployment(platform_id=row.id, deployment_id=platform.deployment))
    await session.commit()
    return row


async def _activity(session: TestSession, event: TestCourseEvent) -> str:
    slug = f"week-1-{uuid.uuid4().hex[:6]}"
    await CourseEventSlug(course_event_id=event.id, slug=slug).create(session)
    return slug


async def _connect(
    session: TestSession,
    row: LtiPlatform,
    course: Course,
    context_id: str = "course-101",
    deployment_id: str = MockPlatform.deployment,
):
    session.add(
        LtiContext(platform_id=row.id, deployment_id=deployment_id, context_id=context_id, course_id=course.id)
    )
    await session.commit()


async def _login(client: TestClient, platform: MockPlatform, method: str = "GET", **extra: str):
    params = {
        "iss": platform.issuer,
        "login_hint": "hint-123",
        "target_link_uri": f"{TOOL}/lti/launch",
        "client_id": platform.client_id,
        **extra,
    }
    if method == "POST":
        return await client.post("/lti/login", data=params)
    return await client.get("/lti/login", params=params)


def _asked(response) -> dict[str, str]:
    location = response.headers["location"]
    return {key: values[0] for key, values in parse_qs(urlsplit(location).query).items()}


async def _launch(
    client: TestClient, platform: MockPlatform, *, cookie: bool = True, **changes: Any
):
    """A whole launch: login, then the platform posting back a token for it."""
    login = await _login(client, platform)
    assert login.status_code == status.HTTP_302_FOUND, login.text
    auth_params = _asked(login)
    token = platform.token(auth_params["nonce"], **changes)
    headers = {"Cookie": f"__Host-lti_states={auth_params['state']}"} if cookie else {}
    response = await client.post(
        "/lti/launch", data={"state": auth_params["state"], "id_token": token}, headers=headers
    )
    return response, auth_params, token


async def _user(session: TestSession, platform: MockPlatform) -> User | None:
    """The account the platform's person is linked to, if any."""
    session.expire_all()
    return (
        await session.exec(
            select(User)
            .join(LtiPerson, col(LtiPerson.user_id) == col(User.id))
            .where(col(LtiPerson.sub) == platform.sub)
        )
    ).first()


async def _by_email(session: TestSession, email: str) -> User | None:
    session.expire_all()
    return (await session.exec(select(User).where(col(User.email) == email))).first()


# -- login ---------------------------------------------------------------------


@pytest.mark.parametrize("method", ["GET", "POST"])
async def test_login_sends_the_browser_to_the_platform(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, method: str
):
    await _register(test_session, lti)
    response = await _login(test_client, lti, method, lti_message_hint="opaque-hint", lti_deployment_id="deployment-1")
    assert response.status_code == status.HTTP_302_FOUND, response.text
    assert response.headers["location"].startswith(lti.auth_url + "?")
    auth_params = _asked(response)
    assert {k: auth_params[k] for k in ("scope", "response_type", "response_mode", "prompt", "client_id")} == {
        "scope": "openid",
        "response_type": "id_token",
        "response_mode": "form_post",
        "prompt": "none",
        "client_id": lti.client_id,
    }
    assert auth_params["redirect_uri"] == f"{TOOL}/lti/launch"
    assert auth_params["login_hint"] == "hint-123"
    assert auth_params["lti_message_hint"] == "opaque-hint"
    assert len(auth_params["state"]) >= 32 and len(auth_params["nonce"]) >= 32
    cookie = response.headers["set-cookie"]
    assert cookie.startswith(f"__Host-lti_states={auth_params['state']};")
    for attribute in ("HttpOnly", "Secure", "SameSite=none", "Path=/"):
        assert attribute.lower() in cookie.lower(), cookie


async def test_login_refuses_what_is_not_registered(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    assert (await _login(test_client, lti)).status_code == status.HTTP_403_FORBIDDEN
    await _register(test_session, lti)
    unknown = await _login(test_client, lti, lti_deployment_id="deployment-9")
    assert unknown.status_code == status.HTTP_403_FORBIDDEN
    assert "deployment" in unknown.text
    other_client = await _login(test_client, lti, client_id="another-client")
    assert other_client.status_code == status.HTTP_403_FORBIDDEN
    incomplete = await test_client.get("/lti/login", params={"iss": lti.issuer})
    assert incomplete.status_code == status.HTTP_400_BAD_REQUEST


# -- launch ----------------------------------------------------------------------


async def test_a_first_launch_makes_a_student_enrolls_them_and_opens_the_activity(
    lti: MockPlatform,
    test_session: TestSession,
    test_client: TestClient,
    test_course: TestCourse,
    test_course_event: TestCourseEvent,
):
    course_id = test_course.id
    row = await _register(test_session, lti)
    await _connect(test_session, row, test_course)
    activity = await _activity(test_session, test_course_event)

    response, auth_params, _ = await _launch(test_client, lti, **{claim("custom"): {"activity": activity}})
    assert response.status_code == status.HTTP_303_SEE_OTHER, response.text
    assert response.headers["location"] == f"/app/?activity={activity}"
    cookies = response.headers.get_list("set-cookie")
    assert any(c.startswith("refresh_token=") for c in cookies)
    # Its state used, the browser has none pending, and no cookie.
    assert any(c.startswith("__Host-lti_states=") and "Max-Age=0" in c for c in cookies)

    user = await _user(test_session, lti)
    assert user is not None and not user.platform_admin
    user_id = user.id
    enrollment = (
        await test_session.exec(
            select(CourseEnrollment).where(col(CourseEnrollment.user_id) == user.id)
        )
    ).all()
    assert [(e.course_id, e.role) for e in enrollment] == [(course_id, "student")]

    # Again: the same account, still one enrollment.
    again, _, _ = await _launch(test_client, lti, **{claim("custom"): {"activity": activity}})
    assert again.status_code == status.HTTP_303_SEE_OTHER
    links = (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).all()
    assert [link.user_id for link in links] == [user_id]
    test_session.expire_all()
    assert len((await test_session.exec(select(CourseEnrollment).where(col(CourseEnrollment.user_id) == user_id))).all()) == 1


async def test_a_course_not_yet_connected_signs_in_and_says_so(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    row = await _register(test_session, lti)
    response, _, _ = await _launch(test_client, lti)
    assert response.status_code == status.HTTP_200_OK
    assert "hasn&#x27;t been connected" in response.text and "Intro to Programming" in response.text
    assert any(c.startswith("refresh_token=") for c in response.headers.get_list("set-cookie"))
    lti_context = (
        await test_session.exec(select(LtiContext).where(col(LtiContext.platform_id) == row.id))
    ).one()
    assert (lti_context.context_id, lti_context.title, lti_context.label, lti_context.course_id) == (
        "course-101",
        "Intro to Programming",
        "CS101",
        None,
    )
    user = await _user(test_session, lti)
    assert user is not None
    assert (
        await test_session.exec(select(CourseEnrollment).where(col(CourseEnrollment.user_id) == user.id))
    ).first() is None


async def test_one_course_id_in_two_deployments_is_two_courses(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_course: TestCourse
):
    """LTI promises a context's id is unique only within a deployment: a
    platform serving two institutions may give both a `course-101`."""
    course_id = test_course.id
    row = await _register(test_session, lti)
    platform_id = row.id
    test_session.add(LtiDeployment(platform_id=platform_id, deployment_id="deployment-2"))
    await test_session.commit()
    await _connect(test_session, row, test_course)

    other, _, _ = await _launch(test_client, lti, **{claim("deployment_id"): "deployment-2"})
    assert other.status_code == status.HTTP_200_OK and "hasn&#x27;t been connected" in other.text
    user = await _user(test_session, lti)
    assert user is not None
    enrollments = (
        await test_session.exec(select(CourseEnrollment).where(col(CourseEnrollment.user_id) == user.id))
    ).all()
    assert enrollments == []
    contexts = (
        await test_session.exec(select(LtiContext).where(col(LtiContext.platform_id) == platform_id))
    ).all()
    assert sorted((c.deployment_id, c.course_id == course_id) for c in contexts) == [
        ("deployment-1", True),
        ("deployment-2", False),
    ]


async def test_where_a_launch_lands(
    lti: MockPlatform,
    test_session: TestSession,
    test_client: TestClient,
    test_course: TestCourse,
    test_course_event: TestCourseEvent,
):
    row = await _register(test_session, lti)
    await _connect(test_session, row, test_course)
    activity = await _activity(test_session, test_course_event)

    # Named in the URL the link targets, rather than a custom parameter.
    by_url, _, _ = await _launch(
        test_client,
        lti,
        **{claim("custom"): DROP, claim("target_link_uri"): f"{TOOL}/lti/launch?activity={activity}"},
    )
    assert by_url.headers["location"] == f"/app/?activity={activity}"

    nothing, _, _ = await _launch(test_client, lti, **{claim("custom"): DROP})
    assert nothing.headers["location"] == "/"

    missing, _, _ = await _launch(test_client, lti, **{claim("custom"): {"activity": "no-such-thing"}})
    assert missing.status_code == 200 and "doesn&#x27;t exist" in missing.text

    other = await Course(name=f"Other {uuid.uuid4().hex[:6]}", description="").create(test_session)
    elsewhere_event = await CourseEvent(
        name="Elsewhere", course_id=other.id, description="", chat_endpoint=""
    ).create(test_session)
    elsewhere = await _activity(test_session, elsewhere_event)
    crossed, _, _ = await _launch(test_client, lti, **{claim("custom"): {"activity": elsewhere}})
    assert crossed.status_code == 200 and "from another course" in crossed.text


async def test_a_launch_is_used_once_and_only_in_the_browser_that_began_it(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti)
    first, auth_params, token = await _launch(test_client, lti)
    assert first.status_code == status.HTTP_200_OK  # not connected, but signed in
    replay = await test_client.post(
        "/lti/launch",
        data={"state": auth_params["state"], "id_token": token},
        headers={"Cookie": f"__Host-lti_states={auth_params['state']}"},
    )
    assert replay.status_code == status.HTTP_400_BAD_REQUEST
    assert "already used" in replay.text

    elsewhere, _, _ = await _launch(test_client, lti, cookie=False)
    assert elsewhere.status_code == status.HTTP_400_BAD_REQUEST
    assert "another browser" in elsewhere.text
    assert not any(c.startswith("refresh_token=") for c in elsewhere.headers.get_list("set-cookie"))


async def test_a_login_left_too_long_is_refused(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti)
    login = await _login(test_client, lti)
    auth_params = _asked(login)
    launch_row = await test_session.get(LtiLaunch, auth_params["state"])
    assert launch_row is not None
    launch_row.expires_at = now() - timedelta(seconds=1)
    test_session.add(launch_row)
    await test_session.commit()
    response = await test_client.post(
        "/lti/launch",
        data={"state": auth_params["state"], "id_token": lti.token(auth_params["nonce"])},
        headers={"Cookie": f"__Host-lti_states={auth_params['state']}"},
    )
    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert "took too long" in response.text
    assert await _user(test_session, lti) is None


async def test_one_browser_holds_its_few_newest_logins_in_one_cookie(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    """A page elsewhere can make a browser begin logins here; however many
    it begins, the browser holds one cookie, of the five newest."""
    await _register(test_session, lti)
    cookie_value, states = "", []
    for _ in range(7):
        login = await _login(test_client, lti) if not cookie_value else await test_client.get(
            "/lti/login",
            params={
                "iss": lti.issuer,
                "login_hint": "hint-123",
                "target_link_uri": f"{TOOL}/lti/launch",
                "client_id": lti.client_id,
            },
            headers={"Cookie": f"__Host-lti_states={cookie_value}"},
        )
        auth_params = _asked(login)
        states.append((auth_params["state"], auth_params["nonce"]))
        [cookie] = login.headers.get_list("set-cookie")
        cookie_value = cookie.split(";")[0].split("=", 1)[1]
    assert cookie_value.split(".") == [state for state, _ in states[-5:]]

    # The oldest fell out: this browser no longer shows it began that launch.
    oldest, nonce = states[0]
    refusal = await test_client.post(
        "/lti/launch",
        data={"state": oldest, "id_token": lti.token(nonce)},
        headers={"Cookie": f"__Host-lti_states={cookie_value}"},
    )
    assert "another browser" in refusal.text

    # A newer one goes through, and the others stay held.
    state, nonce = states[-2]
    launch = await test_client.post(
        "/lti/launch",
        data={"state": state, "id_token": lti.token(nonce)},
        headers={"Cookie": f"__Host-lti_states={cookie_value}"},
    )
    assert launch.status_code == status.HTTP_200_OK
    [remaining] = [c for c in launch.headers.get_list("set-cookie") if c.startswith("__Host-lti_states=")]
    assert remaining.split(";")[0].split("=", 1)[1].split(".") == [s for s, _ in states[2:] if s != state]


async def test_a_refused_token_signs_nobody_in(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti)
    response, _, _ = await _launch(test_client, lti, **{claim("deployment_id"): "deployment-9"})
    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert not any(c.startswith("refresh_token=") for c in response.headers.get_list("set-cookie"))
    assert await _user(test_session, lti) is None


async def test_the_platforms_error_is_said_in_this_sites_words(lti: MockPlatform, test_client: TestClient):
    """Anybody can post an error here, so its description is not repeated:
    the page speaks as this site."""
    response = await test_client.post(
        "/lti/launch", data={"error": "login_required", "error_description": "Call 555-0100 for help"}
    )
    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert "aren&#x27;t signed in to it" in response.text and "555-0100" not in response.text
    odd = await test_client.post("/lti/launch", data={"error": "<b>Pay here</b>"})
    assert "(unknown)" in odd.text and "Pay here" not in odd.text
    error_page = await test_client.post("/lti/launch", data={"error": "invalid_request"})
    assert "(invalid_request)" in error_page.text


# -- who -------------------------------------------------------------------------


async def test_an_admins_email_is_never_signed_in_from_a_course(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_admin: TestAdmin
):
    await _register(test_session, lti, trust_email=True)
    # The account's email has capitals; the platform sends it in lower case.
    response, _, _ = await _launch(test_client, lti, email=test_admin.email.lower())
    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert "administrator" in response.text
    assert (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).first() is None


async def test_an_untrusted_platforms_email_names_nothing(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    """A platform can say any email: until it is trusted, an email it merely
    claims must not become the address other sign-ins match accounts by."""
    await _register(test_session, lti)
    response, _, _ = await _launch(test_client, lti)
    assert response.status_code == status.HTTP_200_OK
    user = await _user(test_session, lti)
    assert user is not None and user.email.endswith("@lti.invalid")
    assert await _by_email(test_session, lti.email) is None


async def test_a_trusted_platforms_email_names_the_account(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti, trust_email=True)
    response, _, _ = await _launch(test_client, lti, email=lti.email.upper())
    assert response.status_code == status.HTTP_200_OK
    assert (await _user(test_session, lti)).email == lti.email  # type: ignore[union-attr]


async def test_an_admins_email_from_an_untrusted_platform_is_refused_like_any_other(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_admin: TestAdmin
):
    await _register(test_session, lti)
    response, _, _ = await _launch(test_client, lti, email=test_admin.email.lower())
    assert response.status_code == status.HTTP_409_CONFLICT
    assert "already exists" in response.text and "administrator's account" not in response.text


async def test_a_linked_account_made_admin_is_never_signed_in_from_a_course(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti)
    await _launch(test_client, lti)
    user = await _user(test_session, lti)
    assert user is not None
    user.platform_admin = True
    test_session.add(user)
    await test_session.commit()
    response, _, _ = await _launch(test_client, lti)
    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert not any(c.startswith("refresh_token=") for c in response.headers.get_list("set-cookie"))


async def test_a_guests_account_is_never_signed_in_from_a_course(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    """A guest link's account is anybody's who held the link: an LMS that
    claims its address gets nothing, even trusted, and a linked account
    later made a guest is refused too."""
    await _register(test_session, lti, trust_email=True)
    guest = await User(email=guest_email(), guest=True).create(test_session)
    response, _, _ = await _launch(test_client, lti, email=guest.email)
    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert "guest" in response.text
    assert (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).first() is None

    test_client.cookies.clear()
    first, _, _ = await _launch(test_client, lti, email=DROP)
    assert first.status_code == status.HTTP_200_OK
    user = await _user(test_session, lti)
    assert user is not None
    user.guest = True
    test_session.add(user)
    await test_session.commit()
    test_client.cookies.clear()
    again, _, _ = await _launch(test_client, lti, email=DROP)
    assert again.status_code == status.HTTP_403_FORBIDDEN
    assert not any(c.startswith("refresh_token=") for c in again.headers.get_list("set-cookie"))


async def test_a_launch_never_enrolls_a_guest(test_session: TestSession, test_course: TestCourse):
    await create_tables_for_models(test_session, User, Course, CourseEnrollment)
    guest = await User(email=guest_email(), guest=True).create(test_session)
    with pytest.raises(Refused) as refusal:
        await enroll(test_session, guest, test_course.id)
    assert refusal.value.status == 403
    enrollments = (
        await test_session.exec(select(CourseEnrollment).where(col(CourseEnrollment.user_id) == guest.id))
    ).all()
    assert enrollments == []


async def test_an_existing_email_is_matched_only_when_the_platform_is_trusted(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    row = await _register(test_session, lti)
    existing = await User(email=lti.email).create(test_session)
    existing_id = existing.id

    refusal, _, _ = await _launch(test_client, lti)
    assert refusal.status_code == status.HTTP_409_CONFLICT
    assert "already exists" in refusal.text

    row.trust_email = True
    test_session.add(row)
    await test_session.commit()
    match, _, _ = await _launch(test_client, lti, **{claim("roles"): [LEARNER]})
    assert match.status_code == status.HTTP_200_OK
    link = (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).one()
    assert link.user_id == existing_id


async def test_an_email_two_accounts_share_matches_neither(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient
):
    await _register(test_session, lti, trust_email=True)
    await User(email=lti.email).create(test_session)
    await User(email=lti.email.upper()).create(test_session)
    response, _, _ = await _launch(test_client, lti)
    assert response.status_code == status.HTTP_409_CONFLICT
    assert "More than one account" in response.text
    assert (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).first() is None


async def test_no_email_is_a_made_up_one(lti: MockPlatform, test_session: TestSession, test_client: TestClient):
    await _register(test_session, lti)
    response, _, _ = await _launch(test_client, lti, email=DROP)
    assert response.status_code == status.HTTP_200_OK
    link = (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == lti.sub))).one()
    user = await test_session.get(User, link.user_id)
    assert user is not None and user.email.startswith("lti-") and user.email.endswith("@lti.invalid")


async def _enrollment(session: TestSession, user_id: uuid.UUID, course_id: uuid.UUID) -> CourseEnrollment:
    session.expire_all()
    return (
        await session.exec(
            select(CourseEnrollment).where(
                col(CourseEnrollment.user_id) == user_id, col(CourseEnrollment.course_id) == course_id
            )
        )
    ).one()


@pytest.mark.parametrize(
    "roles",
    [
        [INSTRUCTOR],
        [TEACHING_ASSISTANT],
        ["Instructor"],
        ["http://purl.imsglobal.org/vocab/lis/v2/system/person#Administrator"],
        ["http://purl.imsglobal.org/vocab/lis/v2/membership#Administrator"],
    ],
)
async def test_a_launch_enrolls_a_student_whatever_its_roles(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_course: TestCourse, roles: list[str]
):
    """The LMS's roles are not read. Who staffs a course here, an admin says
    (the enrollment's role, in the `EnrollUser` panel); and nobody is made a
    platform admin from a course."""
    course_id = test_course.id
    row = await _register(test_session, lti)
    await _connect(test_session, row, test_course)
    response, _, _ = await _launch(test_client, lti, **{claim("roles"): roles})
    assert response.status_code == status.HTTP_200_OK
    user = await _user(test_session, lti)
    assert user is not None and not user.platform_admin
    assert (await _enrollment(test_session, user.id, course_id)).role == "student"


async def test_a_launch_never_changes_a_role(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_course: TestCourse
):
    course_id = test_course.id
    row = await _register(test_session, lti)
    await _connect(test_session, row, test_course)
    await _launch(test_client, lti, **{claim("roles"): [LEARNER]})
    user = await _user(test_session, lti)
    assert user is not None
    user_id = user.id
    enrollment = await _enrollment(test_session, user_id, course_id)
    enrollment.role = "instructor"  # set by an administrator
    test_session.add(enrollment)
    await test_session.commit()
    await _launch(test_client, lti, **{claim("roles"): [LEARNER]})
    assert (await _enrollment(test_session, user_id, course_id)).role == "instructor"


# -- the tool's key ----------------------------------------------------------------


async def test_the_tools_key_is_made_once_and_kept(
    lti: MockPlatform, test_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.delenv("LTI_PRIVATE_KEY", raising=False)
    first = (await test_client.get("/lti/jwks.json")).json()
    second = (await test_client.get("/lti/jwks.json")).json()
    assert first == second
    [key] = first["keys"]
    assert {key["kty"], key["alg"], key["use"], key["e"]} == {"RSA", "RS256", "sig", "AQAB"}
    assert "d" not in key and "p" not in key  # the public half only

    env_pem = new_private_pem()
    monkeypatch.setenv("LTI_PRIVATE_KEY", env_pem.replace("\n", "\\n"))
    assert (await test_client.get("/lti/jwks.json")).json() == {"keys": [public_jwk(env_pem)]}


# -- administering ---------------------------------------------------------------------


async def test_only_a_platform_admin_administers(
    lti: MockPlatform,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_course: TestCourse,
):
    """Not even an instructor: which LMSs may sign people in is the platform's."""
    assert (await test_client.get("/admin/lti", headers=[test_student_header])).status_code == 403
    await CourseEnrollment(user_id=test_student.id, course_id=test_course.id, role="instructor").create(test_session)
    assert (await test_client.get("/admin/lti", headers=[test_student_header])).status_code == 403


async def test_registering_a_platform_and_connecting_its_course(
    lti: MockPlatform,
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    admin = [test_admin_header]
    entry = {
        "name": "Example LMS",
        "issuer": lti.issuer,
        "client_id": lti.client_id,
        "auth_url": lti.auth_url,
        "jwks_url": lti.jwks_url,
        "deployments": [" deployment-1 ", "deployment-1", ""],
    }
    creation = await test_client.post("/admin/lti/platform", json=entry, headers=admin)
    assert creation.status_code == status.HTTP_200_OK, creation.text
    assert creation.json()["deployments"] == ["deployment-1"]
    again = await test_client.post("/admin/lti/platform", json=entry, headers=admin)
    assert again.status_code == status.HTTP_409_CONFLICT
    blank = await test_client.post("/admin/lti/platform", json={**entry, "deployments": [" "]}, headers=admin)
    assert blank.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY
    # Outside development, the LMS's addresses are https: its keyset is what
    # every launch is checked against.
    for field in ("jwks_url", "auth_url"):
        plain = {**entry, field: entry[field].replace("https://", "http://")}
        refusal = await test_client.post("/admin/lti/platform", json=plain, headers=admin)
        assert refusal.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY, field

    overview = (await test_client.get("/admin/lti", headers=admin)).json()
    assert overview["tool"] == {
        "login_url": f"{TOOL}/lti/login",
        "launch_url": f"{TOOL}/lti/launch",
        "jwks_url": f"{TOOL}/lti/jwks.json",
    }
    [mine] = [p for p in overview["platforms"] if p["issuer"] == lti.issuer]
    assert mine["trust_email"] is False

    # It launches now; its course appears, unconnected, for an admin to connect.
    launch, _, _ = await _launch(test_client, lti)
    assert launch.status_code == status.HTTP_200_OK
    overview = (await test_client.get("/admin/lti", headers=admin)).json()
    [context] = [c for c in overview["contexts"] if c["platform_id"] == mine["id"]]
    assert context["course_id"] is None and context["title"] == "Intro to Programming"

    connection = await test_client.post(
        "/admin/lti/context",
        json={"id": context["id"], "course_id": encode_uuid(test_course.id)},
        headers=admin,
    )
    assert connection.status_code == status.HTTP_204_NO_CONTENT
    relaunch, _, _ = await _launch(test_client, lti, **{claim("custom"): DROP})
    assert relaunch.status_code == status.HTTP_303_SEE_OTHER
    # Left out, the course disconnects (as the client sends it).
    disconnection = await test_client.post("/admin/lti/context", json={"id": context["id"]}, headers=admin)
    assert disconnection.status_code == status.HTTP_204_NO_CONTENT
    overview = (await test_client.get("/admin/lti", headers=admin)).json()
    [context] = [c for c in overview["contexts"] if c["platform_id"] == mine["id"]]
    assert context["course_id"] is None

    # Changed: trusted, and a second deployment.
    change_response = await test_client.post(
        "/admin/lti/platform",
        json={**entry, "id": mine["id"], "trust_email": True, "deployments": ["deployment-1", "deployment-2"]},
        headers=admin,
    )
    assert change_response.status_code == status.HTTP_200_OK
    [mine] = [p for p in (await test_client.get("/admin/lti", headers=admin)).json()["platforms"] if p["issuer"] == lti.issuer]
    assert (mine["trust_email"], mine["deployments"]) == (True, ["deployment-1", "deployment-2"])

    removal = await test_client.delete("/admin/lti/platform", params={"id": mine["id"]}, headers=admin)
    assert removal.status_code == status.HTTP_204_NO_CONTENT
    assert (await _login(test_client, lti)).status_code == status.HTTP_403_FORBIDDEN


async def test_a_platform_people_launched_from_keeps_its_issuer_and_client(
    lti: MockPlatform,
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
):
    """Its people and courses are ids in that LMS: under another issuer, user
    57 there would sign in as whoever was user 57 in the first."""
    admin = [test_admin_header]
    entry = {
        "name": "Example LMS",
        "issuer": lti.issuer,
        "client_id": lti.client_id,
        "auth_url": lti.auth_url,
        "jwks_url": lti.jwks_url,
        "deployments": [lti.deployment],
    }
    stored_entry = (await test_client.post("/admin/lti/platform", json=entry, headers=admin)).json()
    # Unused, it may be corrected.
    fix = await test_client.post(
        "/admin/lti/platform", json={**stored_entry, "client_id": "tool-client-2"}, headers=admin
    )
    assert fix.status_code == status.HTTP_200_OK
    back = await test_client.post("/admin/lti/platform", json=stored_entry, headers=admin)
    assert back.status_code == status.HTTP_200_OK

    launch, _, _ = await _launch(test_client, lti)
    assert launch.status_code == status.HTTP_200_OK
    for change in ({"issuer": "https://another-lms.example.edu"}, {"client_id": "tool-client-2"}):
        refusal = await test_client.post("/admin/lti/platform", json={**stored_entry, **change}, headers=admin)
        assert refusal.status_code == status.HTTP_409_CONFLICT, change
        assert "Register the other LMS as a new platform" in refusal.json()["detail"]
    rename = await test_client.post("/admin/lti/platform", json={**stored_entry, "name": "Renamed"}, headers=admin)
    assert rename.status_code == status.HTTP_200_OK


async def test_a_platform_left_without_a_deployment_is_listed(
    lti: MockPlatform, test_session: TestSession, test_client: TestClient, test_admin_header: TestAdminHeader
):
    test_session.add(
        LtiPlatform(
            name="Example LMS",
            issuer=lti.issuer,
            client_id=lti.client_id,
            auth_url=lti.auth_url,
            jwks_url=lti.jwks_url,
        )
    )
    await test_session.commit()
    overview = await test_client.get("/admin/lti", headers=[test_admin_header])
    assert overview.status_code == status.HTTP_200_OK
    [mine] = [p for p in overview.json()["platforms"] if p["issuer"] == lti.issuer]
    assert mine["deployments"] == []
