"""The admin routes for agent tokens: issue one (shown once), list them,
revoke one. Only a platform admin reaches any of them."""

from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timedelta

import pytest
from fastapi import status
from sqlmodel import col, select

from conftest import TestAdmin, TestAdminHeader, TestClient, TestSession, TestStudentHeader
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.agent_token import PREFIX, AgentToken
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models
from utils.base58 import encode_uuid
from utils.time import now

ISSUE = "/admin/agent/token"
LIST = "/admin/agent/tokens"
REVOKE = "/admin/agent/token/revoke"
SIGN_IN = "/login/agent"


@pytest.fixture
async def agents(test_session: TestSession, monkeypatch: pytest.MonkeyPatch):
    await create_tables_for_models(test_session, User, Course, CourseEnrollment, AgentToken)
    monkeypatch.setenv("AGENT_LOGIN", "1")


async def _issue(client: TestClient, header: TestAdminHeader, name: str = "nightly checks", days: int = 30):
    return await client.post(ISSUE, headers=[header], json={"name": name, "days": days})


async def _person(session: TestSession) -> str:
    email = f"agent-target-{uuid.uuid4().hex[:8]}@example.org"
    await User(email=email).create(session)
    return email


def _when(text: str) -> datetime:
    return datetime.fromisoformat(text)


async def _tokens(session: TestSession) -> int:
    session.expire_all()
    return len((await session.exec(select(AgentToken.id))).all())


def _unique(name: str) -> str:
    return f"{name} {uuid.uuid4().hex[:6]}"


async def test_issuing_shows_the_token_once_and_keeps_only_its_digest(
    agents, test_client: TestClient, test_session: TestSession, test_admin: TestAdmin, test_admin_header: TestAdminHeader
):
    admin_id, admin_email = test_admin.id, test_admin.email
    name = _unique("nightly checks")
    before = now()
    answer = await _issue(test_client, test_admin_header, name=f"  {name}  ", days=7)

    assert answer.status_code == status.HTTP_200_OK
    body = answer.json()
    token = body["token"]
    assert token.startswith(PREFIX) and len(token) == len(PREFIX) + 43
    entry = body["entry"]
    assert entry["name"] == name
    assert entry["issued_by"] == admin_email
    assert entry["revoked_at"] is None and entry["last_used_at"] is None
    assert before + timedelta(days=7) <= _when(entry["expires_at"]) <= now() + timedelta(days=7)

    test_session.expire_all()
    row = (await test_session.exec(select(AgentToken).where(col(AgentToken.name) == name))).one()
    assert row.digest == hashlib.sha256(token.encode()).hexdigest()
    assert row.issued_by == admin_id
    assert token not in [str(value) for value in row.model_dump().values()]

    listing = (await test_client.get(LIST, headers=[test_admin_header])).json()
    assert token not in str(listing)


async def test_an_issued_token_signs_in(
    agents, test_client: TestClient, test_session: TestSession, test_admin_header: TestAdminHeader
):
    email = await _person(test_session)
    token = (await _issue(test_client, test_admin_header)).json()["token"]

    answer = await test_client.post(SIGN_IN, headers={"Authorization": f"Agent {token}", "X-Agent-Email": email})

    assert answer.status_code == status.HTTP_200_OK


@pytest.mark.parametrize(
    "body",
    [
        {"name": "x", "days": 0},
        {"name": "x", "days": -1},
        {"name": "x", "days": 366},
        {"name": "x"},
        {"name": "", "days": 30},
        {"name": "   ", "days": 30},
        {"name": "x" * 101, "days": 30},
        {"days": 30},
    ],
)
async def test_a_token_needs_a_name_and_an_expiry_within_a_year(
    body: dict, agents, test_client: TestClient, test_session: TestSession, test_admin_header: TestAdminHeader
):
    before = await _tokens(test_session)

    answer = await test_client.post(ISSUE, headers=[test_admin_header], json=body)

    assert answer.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY
    assert await _tokens(test_session) == before


async def test_the_list_says_whether_sign_in_is_on_and_holds_no_secret(
    agents,
    test_client: TestClient,
    test_admin: TestAdmin,
    test_admin_header: TestAdminHeader,
    monkeypatch: pytest.MonkeyPatch,
):
    admin_email = test_admin.email
    first, second = _unique("first"), _unique("second")
    await _issue(test_client, test_admin_header, name=first)
    await _issue(test_client, test_admin_header, name=second)

    on = (await test_client.get(LIST, headers=[test_admin_header])).json()
    monkeypatch.delenv("AGENT_LOGIN")
    off = (await test_client.get(LIST, headers=[test_admin_header])).json()

    assert on["enabled"] is True and off["enabled"] is False
    mine = [entry for entry in on["tokens"] if entry["name"] in (first, second)]
    assert [entry["name"] for entry in mine] == [second, first]
    assert on["tokens"][:2] == mine, "newest first"
    assert set(mine[0]) == {
        "id", "name", "issued_by", "created_at", "expires_at", "revoked_at", "last_used_at"
    }
    assert mine[0]["issued_by"] == admin_email


async def test_revoking_ends_sign_in_and_keeps_the_first_time(
    agents, test_client: TestClient, test_session: TestSession, test_admin_header: TestAdminHeader
):
    email = await _person(test_session)
    issue = (await _issue(test_client, test_admin_header)).json()
    token, id = issue["token"], issue["entry"]["id"]

    first = await test_client.post(REVOKE, headers=[test_admin_header], json={"id": id})
    again = await test_client.post(REVOKE, headers=[test_admin_header], json={"id": id})

    assert first.status_code == again.status_code == status.HTTP_200_OK
    assert first.json()["revoked_at"] is not None
    assert again.json()["revoked_at"] == first.json()["revoked_at"]
    refusal = await test_client.post(SIGN_IN, headers={"Authorization": f"Agent {token}", "X-Agent-Email": email})
    assert refusal.status_code == status.HTTP_401_UNAUTHORIZED


@pytest.mark.parametrize("id", ["unknown", "malformed"])
async def test_revoking_a_token_that_isnt_there_is_404(
    id: str, agents, test_client: TestClient, test_admin_header: TestAdminHeader
):
    public_id = encode_uuid(uuid.uuid4()) if id == "unknown" else "not-an-id-0OIl"

    answer = await test_client.post(REVOKE, headers=[test_admin_header], json={"id": public_id})

    assert answer.status_code == status.HTTP_404_NOT_FOUND


@pytest.mark.parametrize(
    "method, path, body",
    [("post", ISSUE, {"name": "x", "days": 1}), ("get", LIST, None), ("post", REVOKE, {"id": "x"})],
)
async def test_only_an_admin_reaches_them(
    method: str,
    path: str,
    body: dict | None,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_student_header: TestStudentHeader,
):
    kwargs = {"json": body} if body is not None else {}
    before = await _tokens(test_session)

    as_student = await getattr(test_client, method)(path, headers=[test_student_header], **kwargs)
    as_nobody = await getattr(test_client, method)(path, **kwargs)

    assert as_student.status_code == status.HTTP_403_FORBIDDEN
    assert as_nobody.status_code == status.HTTP_401_UNAUTHORIZED
    assert await _tokens(test_session) == before


@pytest.mark.parametrize("route", ["issue", "list", "revoke"])
async def test_an_agent_session_reaches_none_of_them_even_as_an_admin(
    route: str,
    agents,
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
):
    """An agent signed in as an admin is admin everywhere else. Here it would
    be handed a token of its own, which would outlive revoking the one it
    signed in with, and which it would have seen: so here it is refused."""
    admin_email = f"agent-admin-{uuid.uuid4().hex[:8]}@example.org"
    await User(email=admin_email, platform_admin=True).create(test_session)
    issue = (await _issue(test_client, test_admin_header, name=_unique("as an admin"))).json()
    token, id = issue["token"], issue["entry"]["id"]
    sign_in = await test_client.post(SIGN_IN, headers={"Authorization": f"Agent {token}", "X-Agent-Email": admin_email})
    agent = {"Authorization": f"Bearer {sign_in.json()['access_token']}"}
    assert (await test_client.get("/admin/check", headers=agent)).status_code == status.HTTP_200_OK
    before = await _tokens(test_session)

    answer = {
        "issue": lambda: test_client.post(ISSUE, headers=agent, json={"name": _unique("mine now"), "days": 365}),
        "list": lambda: test_client.get(LIST, headers=agent),
        "revoke": lambda: test_client.post(REVOKE, headers=agent, json={"id": id}),
    }[route]
    refusal = await answer()

    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    assert PREFIX not in refusal.text and issue["entry"]["name"] not in refusal.text
    assert await _tokens(test_session) == before
    still = (await test_client.get(LIST, headers=[test_admin_header])).json()["tokens"]
    assert next(t for t in still if t["id"] == id)["revoked_at"] is None
