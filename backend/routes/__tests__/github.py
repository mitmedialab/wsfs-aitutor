"""Signing in with GitHub: by the primary email, once GitHub has verified it.

GitHub is made up here, through httpx's mock transport: a token endpoint and
the user's list of emails. Anybody can add any address to their GitHub
account without proving it is theirs, so only the address GitHub marks both
primary and verified names an account here.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

import httpx
import pytest

import routes.auth as auth
from conftest import TestClient, TestSession
from database.models.auth import AfterAuthRedirect
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models

TOKEN_URL = "https://github.example/login/oauth/access_token"


class _GitHub:
    def __init__(self) -> None:
        self.emails: list[dict[str, Any]] = []
        self.asked_urls: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.asked_urls.append(f"{request.url.host}{request.url.path}")
        if str(request.url) == TOKEN_URL:
            return httpx.Response(200, json={"access_token": "opaque"})
        if request.url.host == "api.github.com" and request.url.path == "/user/emails":
            return httpx.Response(200, json=self.emails)
        return httpx.Response(404)


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch):
    fake = _GitHub()
    real = httpx.AsyncClient
    monkeypatch.setattr(auth, "AsyncClient", lambda: real(transport=httpx.MockTransport(fake)))
    monkeypatch.setattr(auth.github_config, "client_id", "wsfs-aitutor-test")
    monkeypatch.setattr(auth.github_config, "client_secret", "not-a-real-secret")
    monkeypatch.setattr(auth.github_config, "auth_url", "https://github.example/login/oauth/authorize")
    monkeypatch.setattr(auth.github_config, "token_url", TOKEN_URL)
    return fake


async def _signed_in(client: TestClient) -> httpx.Response:
    start = await client.get("/login/github", params={"route": ""})
    assert start.status_code == 302, start.text
    state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
    return await client.get(
        "/login/github/callback",
        params={"code": "the-code", "state": state},
        cookies={"state": start.cookies["state"]},
    )


async def _account(session: TestSession) -> str:
    await create_tables_for_models(session, User, AfterAuthRedirect)
    return (await User(email=f"{uuid4().hex}@example.edu").create(session)).email


def _email(address: str, *, primary: bool, verified: bool) -> dict[str, Any]:
    return {"email": address, "primary": primary, "verified": verified, "visibility": None}


async def test_the_verified_primary_email_signs_in(test_client: TestClient, test_session: TestSession, github: _GitHub):
    mine = await _account(test_session)
    github.emails = [_email("other@example.org", primary=False, verified=True), _email(mine.upper(), primary=True, verified=True)]

    answer = await _signed_in(test_client)

    assert answer.status_code == 307, answer.text
    assert auth.refresh_token_cookie_key in answer.cookies


@pytest.mark.parametrize(
    "listed",
    [
        "primary, never verified",
        "verified, not primary",
    ],
)
async def test_somebody_elses_address_on_a_github_account_signs_in_as_nobody(
    listed: str, test_client: TestClient, test_session: TestSession, github: _GitHub
):
    """Somebody adds the address of a person who has an account here to their
    own GitHub account. Unverified, or not their primary, it names nobody."""
    theirs = await _account(test_session)
    if listed == "primary, never verified":
        github.emails = [_email(theirs, primary=True, verified=False)]
    else:
        github.emails = [_email(f"{uuid4().hex}@example.org", primary=True, verified=True), _email(theirs, primary=False, verified=True)]

    answer = await _signed_in(test_client)

    assert answer.status_code == 400
    assert auth.refresh_token_cookie_key not in answer.cookies


async def test_without_a_client_github_is_neither_offered_nor_answered(
    test_client: TestClient, github: _GitHub, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(auth.github_config, "client_id", "")

    providers = (await test_client.get("/login/providers")).json()["providers"]

    assert "github" not in [p["path"] for p in providers]
    assert (await test_client.get("/login/github", params={"route": ""})).status_code == 404
    assert (await test_client.get("/login/github/callback")).status_code == 404
    assert github.asked_urls == []
