"""Signing in as an AI agent: `POST /login/agent`.

The agent sends a token an admin issued, and the email of the account it
signs in as, each in a header of its own. What it gets back is the ordinary
access token, so every other route treats it as that person.
"""

from __future__ import annotations

import logging
import uuid
from datetime import timedelta

import pytest
from fastapi import status
from sqlmodel import col, func, select

from sqlalchemy import event

from conftest import TestAdmin, TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.agent_token import PREFIX, AgentToken, digest, mint
from database.models.user import User
from database.models.workspace import Workspace
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from routes.auth import create_access_token
from utils.base58 import encode_uuid
from utils.jwt import decode_token
from utils.time import now

SIGN_IN = "/login/agent"


@pytest.fixture
async def agents(test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    await create_tables_for_models(test_session, User, Course, CourseEnrollment, AgentToken)
    test_client.cookies.clear()
    monkeypatch.setenv("AGENT_LOGIN", "1")


async def _person(session: TestSession, *, admin: bool = False) -> tuple[uuid.UUID, str]:
    email = f"agent-target-{uuid.uuid4().hex[:8]}@example.org"
    user = await User(email=email, platform_admin=admin).create(session)
    return user.id, email


async def _token(
    session: TestSession,
    issuer: TestAdmin,
    *,
    lasts: timedelta = timedelta(days=1),
    revoked: bool = False,
    name: str = "test agent",
) -> str:
    token = mint()
    session.add(
        AgentToken(
            name=name,
            digest=digest(token),
            issued_by=issuer.id,
            expires_at=now() + lasts,
            revoked_at=now() if revoked else None,
        )
    )
    await session.commit()
    return token


def _headers(token: str, email: str) -> dict[str, str]:
    return {"Authorization": f"Agent {token}", "X-Agent-Email": email}


def _bearing(answer) -> dict[str, str]:
    return {"Authorization": f"Bearer {answer.json()['access_token']}"}


async def _row(session: TestSession, token: str) -> AgentToken:
    session.expire_all()
    return (await session.exec(select(AgentToken).where(col(AgentToken.digest) == digest(token)))).one()


async def _people(session: TestSession) -> int:
    return (await session.exec(select(func.count()).select_from(User))).one()


async def test_signs_in_as_the_account_the_header_names(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)

    answer = await test_client.post(SIGN_IN, headers=_headers(token, email))

    assert answer.status_code == status.HTTP_200_OK
    assert answer.json()["expiration_milliseconds"] > 0
    info = await test_client.get("/user/info", headers=_bearing(answer))
    assert info.status_code == status.HTTP_200_OK
    assert info.json()["email"] == email


async def test_gives_no_refresh_cookie(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """Revoking the token is then the end of it, within one access token's life."""
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)

    answer = await test_client.post(SIGN_IN, headers=_headers(token, email))

    assert answer.status_code == status.HTTP_200_OK
    assert "set-cookie" not in answer.headers
    assert "refresh_token" not in test_client.cookies


async def test_the_email_matches_as_the_other_sign_ins_match_it(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """They lower-case what the provider says; so does this."""
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)

    answer = await test_client.post(SIGN_IN, headers=_headers(token, email.upper()))

    assert answer.status_code == status.HTTP_200_OK
    info = await test_client.get("/user/info", headers=_bearing(answer))
    assert info.json()["email"] == email


async def test_an_admin_is_signed_in_to_as_anybody_else(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """Naming an admin's email is how an agent gets admin, and naming anybody
    else's is how it doesn't."""
    _, admin_email = await _person(test_session, admin=True)
    _, student_email = await _person(test_session)
    token = await _token(test_session, test_admin)

    as_admin = await test_client.post(SIGN_IN, headers=_headers(token, admin_email))
    as_student = await test_client.post(SIGN_IN, headers=_headers(token, student_email))

    assert (await test_client.get("/admin/check", headers=_bearing(as_admin))).status_code == 200
    assert (await test_client.get("/admin/check", headers=_bearing(as_student))).status_code == 403


@pytest.mark.parametrize("setting", [None, "", "0", "true", "yes"])
async def test_off_unless_agent_login_is_1(
    setting: str | None,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    monkeypatch: pytest.MonkeyPatch,
):
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)
    if setting is None:
        monkeypatch.delenv("AGENT_LOGIN", raising=False)
    else:
        monkeypatch.setenv("AGENT_LOGIN", setting)

    answer = await test_client.post(SIGN_IN, headers=_headers(token, email))

    assert answer.status_code == status.HTTP_404_NOT_FOUND


REFUSALS = [
    "unknown email",
    "unknown token",
    "expired token",
    "revoked token",
    "no authorization",
    "bearer scheme",
    "token without scheme",
    "no email header",
    "empty email",
]


@pytest.mark.parametrize("case", REFUSALS)
async def test_every_refusal_is_the_same_401(
    case: str, agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """A caller can't tell a wrong email from a wrong token, and no account
    is ever made."""
    _, email = await _person(test_session)
    live = await _token(test_session, test_admin)
    headers = {
        "unknown email": lambda: _headers(live, "nobody-here@example.org"),
        "unknown token": lambda: _headers(mint(), email),
        "no authorization": lambda: {"X-Agent-Email": email},
        "bearer scheme": lambda: {"Authorization": f"Bearer {live}", "X-Agent-Email": email},
        "token without scheme": lambda: {"Authorization": live, "X-Agent-Email": email},
        "no email header": lambda: {"Authorization": f"Agent {live}"},
        "empty email": lambda: _headers(live, ""),
    }
    if case == "expired token":
        case_headers = _headers(await _token(test_session, test_admin, lasts=-timedelta(minutes=1)), email)
    elif case == "revoked token":
        case_headers = _headers(await _token(test_session, test_admin, revoked=True), email)
    else:
        case_headers = headers[case]()
    before = await _people(test_session)

    answer = await test_client.post(SIGN_IN, headers=case_headers)

    assert answer.status_code == status.HTTP_401_UNAUTHORIZED
    assert answer.json() == {"detail": "Agent sign-in refused."}
    assert answer.headers.get("www-authenticate") == "Agent"
    assert await _people(test_session) == before


async def test_a_sign_in_is_remembered_and_a_refusal_is_not(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    _, email = await _person(test_session)
    used_token = await _token(test_session, test_admin)
    revoked_token = await _token(test_session, test_admin, revoked=True)
    unused_token = await _token(test_session, test_admin)
    before = now()

    assert (await test_client.post(SIGN_IN, headers=_headers(used_token, email))).status_code == 200
    assert (await test_client.post(SIGN_IN, headers=_headers(revoked_token, email))).status_code == 401
    assert (
        await test_client.post(SIGN_IN, headers=_headers(unused_token, "nobody-here@example.org"))
    ).status_code == 401

    last = (await _row(test_session, used_token)).last_used_at
    assert last is not None and last >= before
    assert (await _row(test_session, revoked_token)).last_used_at is None
    assert (await _row(test_session, unused_token)).last_used_at is None


async def test_every_use_is_logged_by_name_and_never_by_token(
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    caplog: pytest.LogCaptureFixture,
):
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin, name="nightly checks")
    revoked_token = await _token(test_session, test_admin, revoked=True, name="old laptop")
    stranger = mint()

    with caplog.at_level(logging.INFO, logger="routes.agent_login"):
        await test_client.post(SIGN_IN, headers=_headers(token, email))
        await test_client.post(SIGN_IN, headers=_headers(revoked_token, email))
        await test_client.post(SIGN_IN, headers=_headers(stranger, email))
        await test_client.post(SIGN_IN, headers=_headers(token, "nobody-here@example.org"))

    records = [r for r in caplog.records if r.name == "routes.agent_login"]
    lines = [r.getMessage() for r in records]
    assert len(lines) == 4, lines
    # Warnings, all: a deployment's default logging prints nothing quieter.
    assert {r.levelno for r in records} == {logging.WARNING}
    sign_in_line, was_revoked, unknown, nobody = lines
    assert "nightly checks" in sign_in_line and email in sign_in_line and "signed in" in sign_in_line
    assert "old laptop" in was_revoked and "revoked" in was_revoked
    assert "unknown token" in unknown and email in unknown
    assert "nightly checks" in nobody and "no account" in nobody
    for line in lines:
        for secret in (token, revoked_token, stranger):
            assert secret not in line
            assert secret[len("wsfs_agent_") :][:12] not in line


async def test_the_session_names_the_token_that_made_it(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """So a route can tell an agent's session from the person's own, and
    refuse it what an agent should never be handed (`/admin/agent/*`)."""
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)
    token_id = (await _row(test_session, token)).id

    answer = await test_client.post(SIGN_IN, headers=_headers(token, email))

    claims = decode_token(answer.json()["access_token"])
    assert claims is not None and claims["agent"] == str(token_id)


@pytest.mark.parametrize("ending", ["revoked", "expired", "deleted"])
async def test_an_agent_session_ends_the_moment_its_token_does(
    ending: str, agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """Not when its access token runs out: every request an agent's session
    makes asks whether the token that made it still stands."""
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin)
    answer = await test_client.post(SIGN_IN, headers=_headers(token, email))
    assert (await test_client.get("/user/info", headers=_bearing(answer))).status_code == 200

    token_row = await _row(test_session, token)
    if ending == "deleted":
        await test_session.delete(token_row)
    elif ending == "revoked":
        token_row.revoked_at = now()
    else:
        token_row.expires_at = now() - timedelta(seconds=1)
    await test_session.commit()

    assert (await test_client.get("/user/info", headers=_bearing(answer))).status_code == 401


async def test_only_an_agent_session_pays_a_query_for_that(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """A person's request makes the queries it always made; an agent's, one more."""
    user_id, email = await _person(test_session)
    token = await _token(test_session, test_admin)
    sign_in = await test_client.post(SIGN_IN, headers=_headers(token, email))
    ordinary = {"Authorization": f"Bearer {create_access_token(user_id)}"}

    statements: list[str] = []

    def counted(conn, cursor, statement, *rest):
        statements.append(statement)

    async def queries(headers: dict[str, str]) -> int:
        statements.clear()
        event.listen(db.engine.sync_engine, "before_cursor_execute", counted)
        try:
            assert (await test_client.get("/user/info", headers=headers)).status_code == 200
        finally:
            event.remove(db.engine.sync_engine, "before_cursor_execute", counted)
        return len(statements)

    person = await queries(ordinary)
    agent = await queries(_bearing(sign_in))

    # `/user/info` makes one query of its own, and a person's request no more.
    assert person == 1, statements
    assert agent == person + 1


@pytest.mark.parametrize("twice", ["X-Agent-Email", "Authorization"])
async def test_a_header_given_twice_is_refused(
    twice: str,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    caplog: pytest.LogCaptureFixture,
):
    """Whichever of the two a proxy checked, the server would read the
    first: an admin's email ahead of the placeholder the proxy let through."""
    _, admin_email = await _person(test_session, admin=True)
    _, student_email = await _person(test_session)
    live = await _token(test_session, test_admin)
    headers = (
        [("Authorization", f"Agent {live}"), ("X-Agent-Email", admin_email), ("X-Agent-Email", student_email)]
        if twice == "X-Agent-Email"
        else [("Authorization", f"Agent {live}"), ("Authorization", f"Agent {mint()}"), ("X-Agent-Email", student_email)]
    )
    before = await _people(test_session)

    with caplog.at_level(logging.INFO, logger="routes.agent_login"):
        answer = await test_client.post(SIGN_IN, headers=headers)

    assert answer.status_code == status.HTTP_401_UNAUTHORIZED
    assert answer.json() == {"detail": "Agent sign-in refused."}
    assert await _people(test_session) == before
    assert (await _row(test_session, live)).last_used_at is None
    lines = [r.getMessage() for r in caplog.records if r.name == "routes.agent_login"]
    assert len(lines) == 1 and twice.lower() in lines[0].lower() and "twice" in lines[0], lines
    assert live not in lines[0] and admin_email not in lines[0]


async def _logged(caplog: pytest.LogCaptureFixture, client: TestClient, headers) -> list[str]:
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="routes.agent_login"):
        await client.post(SIGN_IN, headers=headers)
    return [r.getMessage() for r in caplog.records if r.name == "routes.agent_login"]


@pytest.mark.parametrize("presented", ["a live token", "no token", "an unknown token"])
@pytest.mark.parametrize("shape", ["bare", "with its scheme"])
async def test_a_token_where_the_email_goes_is_never_logged(
    presented: str,
    shape: str,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    caplog: pytest.LogCaptureFixture,
):
    """A proxy that swaps the wrong header puts a token in `X-Agent-Email`;
    the log line that refuses it must not then hold it."""
    live = await _token(test_session, test_admin)
    misplaced_token = mint()
    email = misplaced_token if shape == "bare" else f"Agent {misplaced_token}"
    headers = {"X-Agent-Email": email}
    if presented == "a live token":
        headers["Authorization"] = f"Agent {live}"
    elif presented == "an unknown token":
        headers["Authorization"] = f"Agent {mint()}"

    lines = await _logged(caplog, test_client, headers)

    assert len(lines) == 1, lines
    assert PREFIX not in lines[0] and misplaced_token[len(PREFIX) :][:8] not in lines[0], lines
    assert "not shown" in lines[0]


async def test_the_email_is_logged_quoted_and_cut_short(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin, caplog: pytest.LogCaptureFixture
):
    """Quoted, so a control character in it is seen for what it is rather
    than acted on; cut short, so a header holding something long and
    unexpected isn't all copied into the log."""
    live = await _token(test_session, test_admin)
    tabbed_email = "some\tone@example.org"
    long = "x" * 300 + "@example.org"

    [quoted] = await _logged(caplog, test_client, _headers(live, tabbed_email))
    [cut] = await _logged(caplog, test_client, _headers(live, long))

    assert repr(tabbed_email) in quoted and "\t" not in quoted
    assert "'" + "x" * 80 in cut and "x" * 81 not in cut and "@example.org" not in cut


# -- what an agent may not do as the person it signed in as -----------------------


async def test_an_agent_cannot_sign_out_the_person_it_signed_in_as(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    """Logging out ends the person's sessions on every device, so an agent's
    session is refused it. The agent's own session ends when its token does."""
    user_id, email = await _person(test_session)
    token = await _token(test_session, test_admin)
    sign_in = await test_client.post(SIGN_IN, headers=_headers(token, email))
    person_before = await test_session.get(User, user_id)
    assert person_before is not None
    before = person_before.refresh_token_version

    refusal = await test_client.post("/login/logout", headers=_bearing(sign_in))

    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    test_session.expire_all()
    person_after = await test_session.get(User, user_id)
    assert person_after is not None and person_after.refresh_token_version == before
    person = {"Authorization": f"Bearer {create_access_token(user_id)}"}
    assert (await test_client.post("/login/logout", headers=person)).status_code == status.HTTP_200_OK


@pytest.mark.parametrize("platform_admin", [True, False])
async def test_an_agent_signed_in_as_an_admin_makes_users_but_not_admins(
    platform_admin: bool,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
):
    """It may add people, as the admin could. It may not say who is a
    platform admin, either way: an admin it made would keep that reach after
    its token is revoked, and one it unmade would be locked out by it."""
    _, admin_email = await _person(test_session, admin=True)
    token = await _token(test_session, test_admin)
    agent = _bearing(await test_client.post(SIGN_IN, headers=_headers(token, admin_email)))
    plain = f"made-by-agent-{uuid.uuid4().hex[:8]}@example.org"
    assert (await test_client.post("/admin/user/create", headers=agent, json={"email": plain})).status_code == 200

    _, existing = await _person(test_session, admin=not platform_admin)
    body = {"email": existing, "platform_admin": platform_admin}
    refusal = await test_client.post("/admin/user/create", headers=agent, json=body)

    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    test_session.expire_all()
    user = (await test_session.exec(select(User).where(col(User.email) == existing))).one()
    assert user.platform_admin is (not platform_admin)


async def test_an_agent_may_share_a_workspace(
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    test_student,
    test_workspace,
):
    """Sharing is something an agent working with a student is meant to do."""
    test_student.email = f"agent-sharer-{uuid.uuid4().hex[:8]}@example.org"
    await test_session.commit()
    token = await _token(test_session, test_admin)
    agent = _bearing(await test_client.post(SIGN_IN, headers=_headers(token, test_student.email)))

    share_response = await test_client.post("/workspace/share", headers=agent, json={"workspace_id": encode_uuid(test_workspace.id)})

    assert share_response.status_code == status.HTTP_204_NO_CONTENT
    assert await Workspace.Is_Shared(test_session, test_workspace.id)
