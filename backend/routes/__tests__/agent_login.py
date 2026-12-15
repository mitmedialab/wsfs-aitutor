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

from conftest import TestAdmin, TestClient, TestSession
from database.models.agent_token import AgentToken, digest, mint
from database.models.user import RoleType, User
from database.sqlmodel_utils.management import create_tables_for_models
from utils.time import now

SIGN_IN = "/login/agent"


@pytest.fixture
async def agents(test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    await create_tables_for_models(test_session, User, AgentToken)
    test_client.cookies.clear()
    monkeypatch.setenv("AGENT_LOGIN", "1")


async def _person(session: TestSession, role: RoleType = "student") -> tuple[uuid.UUID, str]:
    email = f"agent-target-{uuid.uuid4().hex[:8]}@example.org"
    user = await User(email=email, role=role).create(session)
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
    _, admin_email = await _person(test_session, "admin")
    _, student_email = await _person(test_session, "student")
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
        made = _headers(await _token(test_session, test_admin, lasts=-timedelta(minutes=1)), email)
    elif case == "revoked token":
        made = _headers(await _token(test_session, test_admin, revoked=True), email)
    else:
        made = headers[case]()
    before = await _people(test_session)

    answer = await test_client.post(SIGN_IN, headers=made)

    assert answer.status_code == status.HTTP_401_UNAUTHORIZED
    assert answer.json() == {"detail": "Agent sign-in refused."}
    assert answer.headers.get("www-authenticate") == "Agent"
    assert await _people(test_session) == before


async def test_a_sign_in_is_remembered_and_a_refusal_is_not(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin
):
    _, email = await _person(test_session)
    used = await _token(test_session, test_admin)
    revoked = await _token(test_session, test_admin, revoked=True)
    unused = await _token(test_session, test_admin)
    before = now()

    assert (await test_client.post(SIGN_IN, headers=_headers(used, email))).status_code == 200
    assert (await test_client.post(SIGN_IN, headers=_headers(revoked, email))).status_code == 401
    assert (
        await test_client.post(SIGN_IN, headers=_headers(unused, "nobody-here@example.org"))
    ).status_code == 401

    last = (await _row(test_session, used)).last_used_at
    assert last is not None and last >= before
    assert (await _row(test_session, revoked)).last_used_at is None
    assert (await _row(test_session, unused)).last_used_at is None


async def test_every_use_is_logged_by_name_and_never_by_token(
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin: TestAdmin,
    caplog: pytest.LogCaptureFixture,
):
    _, email = await _person(test_session)
    token = await _token(test_session, test_admin, name="nightly checks")
    revoked = await _token(test_session, test_admin, revoked=True, name="old laptop")
    stranger = mint()

    with caplog.at_level(logging.INFO, logger="routes.agent_login"):
        await test_client.post(SIGN_IN, headers=_headers(token, email))
        await test_client.post(SIGN_IN, headers=_headers(revoked, email))
        await test_client.post(SIGN_IN, headers=_headers(stranger, email))
        await test_client.post(SIGN_IN, headers=_headers(token, "nobody-here@example.org"))

    records = [r for r in caplog.records if r.name == "routes.agent_login"]
    lines = [r.getMessage() for r in records]
    assert len(lines) == 4, lines
    # Warnings, all: a deployment's default logging prints nothing quieter.
    assert {r.levelno for r in records} == {logging.WARNING}
    signed, was_revoked, unknown, nobody = lines
    assert "nightly checks" in signed and email in signed and "signed in" in signed
    assert "old laptop" in was_revoked and "revoked" in was_revoked
    assert "unknown token" in unknown and email in unknown
    assert "nightly checks" in nobody and "no account" in nobody
    for line in lines:
        for secret in (token, revoked, stranger):
            assert secret not in line
            assert secret[len("wsfs_agent_") :][:12] not in line
