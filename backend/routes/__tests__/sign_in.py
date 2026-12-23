"""What every sign-in through a provider holds to, whichever it is
(`routes/auth.py`):

- a callback this browser didn't begin signs nobody in, one that says nothing
  about where it began included;
- the cookie that remembers a sign-in goes only over https, and only with a
  page load from another site;
- an email the provider says it has not verified names nobody here;
- where a sign-in was to land is forgotten when it finishes, and a day after
  it began when it doesn't.

Each provider's own exchange is in its own file (`oidc.py`, `microsoft.py`,
`github.py`).
"""

from __future__ import annotations

import base64
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from uuid import uuid4

import httpx
import pytest
from sqlmodel import col, select

import routes.auth as auth
from conftest import TestClient, TestSession
from database.models.auth import AfterAuthRedirect
from routes.__tests__ import github as with_github
from routes.__tests__ import microsoft as with_microsoft
from routes.__tests__ import oidc as with_oidc
from routes.__tests__.github import github
from routes.__tests__.microsoft import microsoft
from routes.__tests__.oidc import _account, provider
from utils.time import now

__all__ = ["github", "microsoft", "provider"]


@dataclass
class Way:
    """One way of signing in, with a made-up provider behind it."""

    start: str
    callback: str
    fake: Any
    signed_in: Callable[[TestClient], Awaitable[httpx.Response]]

    def names(self, email: str) -> None:
        self.fake.email = email
        self.fake.emails = [{"email": email, "primary": True, "verified": True}]


@pytest.fixture(params=["oidc", "microsoft", "github"])
def way(request: pytest.FixtureRequest, test_client: TestClient):
    test_client.cookies.clear()
    fixture = {"oidc": "provider", "microsoft": "microsoft", "github": "github"}[request.param]
    signed_in = {"oidc": with_oidc, "microsoft": with_microsoft, "github": with_github}[request.param]._signed_in
    callback = auth.oidc_redirect_path if request.param == "oidc" else f"/{request.param}/callback"
    yield Way(f"/login/{request.param}", f"/login{callback}", request.getfixturevalue(fixture), signed_in)
    test_client.cookies.clear()


def is_signed_in(answer: httpx.Response) -> bool:
    return auth.refresh_token_cookie_key in answer.cookies


async def test_a_callback_this_browser_never_began_signs_nobody_in(
    test_client: TestClient, test_session: TestSession, way: Way
):
    """Somebody sends a person a link that would finish their OWN sign-in, for
    the person to work in an account that isn't theirs."""
    way.names((await _account(test_session)).email)

    answers = [
        await test_client.get(way.callback, params={"code": "the-code"}),
        await test_client.get(way.callback, params={"code": "the-code", "state": ""}, cookies={"state": ""}),
        await test_client.get(way.callback, params={"code": "the-code", "state": "another"}, cookies={"state": "mine"}),
    ]

    assert [(answer.status_code, is_signed_in(answer)) for answer in answers] == [(400, False)] * 3
    assert is_signed_in(await way.signed_in(test_client))


async def test_the_cookie_of_a_sign_in_goes_only_over_https(
    test_client: TestClient, test_session: TestSession, way: Way, monkeypatch: pytest.MonkeyPatch
):
    _ = await _account(test_session)
    cookies = {}
    for site in ("https://tutor.example.edu", "http://localhost:8001"):
        monkeypatch.setattr(auth, "base_uri", site)
        start = await test_client.get(way.start, params={"route": ""})
        cookies[site] = {part.strip().lower() for part in start.headers["set-cookie"].split(";")[1:]}

    assert cookies == {
        "https://tutor.example.edu": {"httponly", "path=/", "samesite=lax", "secure"},
        "http://localhost:8001": {"httponly", "path=/", "samesite=lax"},
    }


@pytest.mark.parametrize("name", ["oidc", "microsoft"])
async def test_an_email_the_provider_has_not_verified_names_nobody(
    name: str, test_client: TestClient, test_session: TestSession, request: pytest.FixtureRequest
):
    """GitHub says it of each address: see `github.py`. A provider that says
    nothing of it is taken at its word, as most tests here do."""
    fake = request.getfixturevalue({"oidc": "provider", "microsoft": "microsoft"}[name])
    signed_in = {"oidc": with_oidc, "microsoft": with_microsoft}[name]._signed_in
    fake.email = (await _account(test_session)).email

    outcomes = {}
    for said in (False, "false", True):
        fake.claims = {"email_verified": said}
        outcomes[said] = is_signed_in(await signed_in(test_client))
        test_client.cookies.clear()

    assert outcomes == {False: False, "false": False, True: True}


async def _begun(session: TestSession, path: str) -> str:
    return await auth.create_state(session, base64.urlsafe_b64encode(path.encode()).decode())


async def _remembered(session: TestSession) -> set[str]:
    return set((await session.exec(select(AfterAuthRedirect.state).execution_options(populate_existing=True))).all())


async def test_a_finished_sign_in_is_forgotten(test_client: TestClient, test_session: TestSession, way: Way):
    way.names((await _account(test_session)).email)
    path = f"/app/?activity={uuid4().hex}"
    state = await _begun(test_session, path)

    answer = await test_client.get(way.callback, params={"code": "the-code", "state": state}, cookies={"state": state})

    assert answer.headers["location"] == auth.base_uri + path
    assert state not in await _remembered(test_session)


async def test_one_nobody_finished_is_forgotten_a_day_later(test_session: TestSession):
    _ = await _account(test_session)
    old, recent = await _begun(test_session, "/app/"), await _begun(test_session, "/app/")
    row = (await test_session.exec(select(AfterAuthRedirect).where(col(AfterAuthRedirect.state) == old))).one()
    row.created_at = now() - timedelta(days=1, minutes=1)
    test_session.add(row)
    await test_session.commit()

    latest = await _begun(test_session, "/app/")

    assert {old, recent, latest} & await _remembered(test_session) == {recent, latest}
