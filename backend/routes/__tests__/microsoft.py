"""Signing in with Microsoft: one organisation's people, by RS256 tokens only.

Microsoft is made up here: a token endpoint and a key set for one tenant,
served through httpx's mock transport, signing ID tokens with an RSA key made
for the test. Every Entra organisation decides what its own tokens say as
`email`, so a token counts only when the configured tenant issued it; and
the algorithm is RS256 whatever the token's header claims.
"""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from jose import JWTError, jwk, jwt

import routes.auth as auth
from conftest import TestClient, TestSession
from database.models.auth import AfterAuthRedirect
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models

TENANT = "00000000-0000-4000-8000-000000000001"
ELSEWHERE = "00000000-0000-4000-8000-000000000002"
CLIENT = "wsfs-aitutor-test"
AUTHORITY = "https://login.microsoftonline.com"


class _Microsoft:
    def __init__(self) -> None:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.private = key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        ).decode()
        public = key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        self.jwk = {**jwk.construct(public, "RS256").to_dict(), "kid": "k1", "use": "sig"}
        self.email = ""
        self.claims: dict[str, Any] = {}
        self.algorithm = "RS256"

    def id_token(self) -> str:
        now = int(time.time())
        claims = {
            "iss": f"{AUTHORITY}/{TENANT}/v2.0",
            "tid": TENANT,
            "aud": CLIENT,
            "sub": "someone",
            "email": self.email,
            "iat": now,
            "exp": now + 300,
            **self.claims,
        }
        return jwt.encode(claims, self.private, algorithm=self.algorithm, headers={"kid": "k1"})

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == f"/{TENANT}/oauth2/v2.0/token":
            return httpx.Response(200, json={"id_token": self.id_token(), "access_token": "opaque"})
        if path == f"/{TENANT}/discovery/v2.0/keys":
            return httpx.Response(200, json={"keys": [self.jwk]})
        return httpx.Response(404)


@pytest.fixture
def microsoft(monkeypatch: pytest.MonkeyPatch):
    made = _Microsoft()
    real = httpx.AsyncClient
    monkeypatch.setattr(auth, "AsyncClient", lambda: real(transport=httpx.MockTransport(made)))
    monkeypatch.setattr(auth, "microsoft_tenant", TENANT)
    monkeypatch.setattr(auth.microsoft_config, "client_id", CLIENT)
    monkeypatch.setattr(auth.microsoft_config, "client_secret", "not-a-real-secret")
    monkeypatch.setattr(auth.microsoft_config, "auth_url", f"{AUTHORITY}/{TENANT}/oauth2/v2.0/authorize")
    monkeypatch.setattr(auth.microsoft_config, "token_url", f"{AUTHORITY}/{TENANT}/oauth2/v2.0/token")
    return made


async def _signed_in(client: TestClient) -> httpx.Response:
    started = await client.get("/login/microsoft", params={"route": ""})
    assert started.status_code == 302, started.text
    assert urlparse(started.headers["location"]).path == f"/{TENANT}/oauth2/v2.0/authorize"
    state = parse_qs(urlparse(started.headers["location"]).query)["state"][0]
    return await client.get(
        "/login/microsoft/callback",
        params={"code": "the-code", "state": state},
        cookies={"state": started.cookies["state"]},
    )


async def _account(session: TestSession) -> User:
    await create_tables_for_models(session, User, AfterAuthRedirect)
    return await User(email=f"{uuid4().hex}@example.edu").create(session)


async def test_somebody_in_the_organisation_is_signed_in(
    test_client: TestClient, test_session: TestSession, microsoft: _Microsoft
):
    microsoft.email = (await _account(test_session)).email

    answer = await _signed_in(test_client)

    assert answer.status_code == 307, answer.text
    assert auth.refresh_token_cookie_key in answer.cookies


async def test_a_token_from_another_organisation_is_refused(
    test_client: TestClient, test_session: TestSession, microsoft: _Microsoft
):
    """Another organisation's admin may give any of its accounts any email."""
    microsoft.email = (await _account(test_session)).email

    microsoft.claims = {"iss": f"{AUTHORITY}/{ELSEWHERE}/v2.0", "tid": ELSEWHERE}
    with pytest.raises(JWTError):  # unhandled, so a 500 to the browser
        await _signed_in(test_client)

    microsoft.claims = {"tid": ELSEWHERE}
    answer = await _signed_in(test_client)
    assert answer.status_code == 400
    assert auth.refresh_token_cookie_key not in answer.cookies


async def test_only_rs256_is_accepted_whatever_the_token_says(
    test_client: TestClient, test_session: TestSession, microsoft: _Microsoft
):
    microsoft.email = (await _account(test_session)).email
    microsoft.algorithm = "RS384"  # the right key, an algorithm the token names for itself
    with pytest.raises(JWTError):
        await _signed_in(test_client)


async def test_without_a_tenant_microsoft_is_neither_offered_nor_answered(
    test_client: TestClient, microsoft: _Microsoft, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(auth, "microsoft_tenant", "")

    offered = (await test_client.get("/login/providers")).json()["providers"]

    assert "microsoft" not in [p["path"] for p in offered]
    assert (await test_client.get("/login/microsoft", params={"route": ""})).status_code == 404
    assert (await test_client.get("/login/microsoft/callback")).status_code == 404
