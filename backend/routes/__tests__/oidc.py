"""Signing in through your own OpenID Connect provider, end to end.

The provider is made up here: a discovery document, a token endpoint and a key
set, served through httpx's mock transport, signing ID tokens with an RSA key
generated for the test. What is checked is the backend's side of the
exchange: the state it hands out comes back, the ID token is verified against
the provider's keys, issuer and audience, and only somebody who already has an
account is let in.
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

ISSUER = "https://sso.example.edu"
CLIENT = "wsfs-aitutor-test"


class _Provider:
    def __init__(self, signs_with: list[str] | None = None) -> None:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.private = key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode()
        public = key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        self.jwk = {**jwk.construct(public, "RS256").to_dict(), "kid": "k1", "use": "sig"}
        self.signs_with = signs_with or ["RS256"]
        self.email = ""
        self.claims: dict[str, Any] = {}

    def id_token(self) -> str:
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "aud": CLIENT,
            "sub": "someone",
            "email": self.email,
            "iat": now,
            "exp": now + 300,
            **self.claims,
        }
        return jwt.encode(claims, self.private, algorithm="RS256", headers={"kid": "k1"})

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/.well-known/openid-configuration":
            return httpx.Response(
                200,
                json={
                    "issuer": ISSUER,
                    "authorization_endpoint": f"{ISSUER}/authorize",
                    "token_endpoint": f"{ISSUER}/token",
                    "jwks_uri": f"{ISSUER}/jwks",
                    "id_token_signing_alg_values_supported": self.signs_with,
                },
            )
        if path == "/token":
            form = parse_qs(request.content.decode())
            assert form["client_id"] == [CLIENT] and form["code"] == ["the-code"], form
            return httpx.Response(200, json={"id_token": self.id_token(), "access_token": "opaque"})
        if path == "/jwks":
            return httpx.Response(200, json={"keys": [self.jwk]})
        return httpx.Response(404)


@pytest.fixture
def provider(monkeypatch: pytest.MonkeyPatch):
    fake = _Provider()
    real = httpx.AsyncClient
    monkeypatch.setattr(auth, "AsyncClient", lambda: real(transport=httpx.MockTransport(fake)))
    monkeypatch.setattr(auth, "oidc_issuer", ISSUER)
    monkeypatch.setattr(auth, "_oidc_discovery_document", None)
    monkeypatch.setattr(auth.oidc_config, "client_id", CLIENT)
    monkeypatch.setattr(auth.oidc_config, "client_secret", "not-a-real-secret")
    return fake


async def _signed_in(client: TestClient) -> httpx.Response:
    """Start at the login route, come back to the callback as the provider would."""
    start = await client.get("/login/oidc", params={"route": ""})
    assert start.status_code == 302, start.text
    sent_to = urlparse(start.headers["location"])
    assert f"{sent_to.scheme}://{sent_to.netloc}{sent_to.path}" == f"{ISSUER}/authorize"
    state = parse_qs(sent_to.query)["state"][0]
    # The redirect URI registered with the provider: it must not move.
    assert parse_qs(sent_to.query)["redirect_uri"][0].endswith("/login/mit/callback")
    return await client.get(
        "/login/mit/callback",
        params={"code": "the-code", "state": state},
        cookies={"state": start.cookies["state"]},
    )


async def _account(session: TestSession) -> User:
    await create_tables_for_models(session, User, AfterAuthRedirect)
    return await User(email=f"{uuid4().hex}@example.edu").create(session)


async def test_somebody_with_an_account_is_signed_in(
    test_client: TestClient, test_session: TestSession, provider: _Provider
):
    user = await _account(test_session)
    provider.email = user.email.upper()  # providers do not all lower-case

    answer = await _signed_in(test_client)

    assert answer.status_code == 307, answer.text
    assert auth.refresh_token_cookie_key in answer.cookies


async def test_nobody_is_signed_in_without_an_account(
    test_client: TestClient, test_session: TestSession, provider: _Provider
):
    await _account(test_session)
    provider.email = f"{uuid4().hex}@example.edu"
    answer = await _signed_in(test_client)
    assert answer.status_code == 400
    assert answer.json()["detail"] == "User not found"


async def test_a_token_for_another_client_or_issuer_is_refused(
    test_client: TestClient, test_session: TestSession, provider: _Provider
):
    user = await _account(test_session)
    provider.email = user.email
    for wrong in ({"aud": "somebody-else"}, {"iss": "https://elsewhere.example.edu"}):
        provider.claims = wrong
        with pytest.raises(JWTError):  # unhandled, so a 500 to the browser
            await _signed_in(test_client)


async def test_only_the_algorithms_the_provider_names_are_accepted(
    test_client: TestClient, test_session: TestSession, provider: _Provider
):
    user = await _account(test_session)
    provider.email = user.email
    provider.signs_with = ["ES256"]  # it says ES256; this token is RS256
    with pytest.raises(JWTError):
        await _signed_in(test_client)


async def test_a_callback_with_somebody_elses_state_is_refused(
    test_client: TestClient, test_session: TestSession, provider: _Provider
):
    await _account(test_session)
    answer = await test_client.get(
        "/login/mit/callback", params={"code": "the-code", "state": "forged"}, cookies={"state": "mine"}
    )
    assert answer.status_code == 400


@pytest.mark.parametrize(
    "route, lands",
    [
        ("/app/?activity=loops", "/app/?activity=loops"),
        ("@evil.example/", ""),
        (".evil.example/", ""),
        ("//evil.example/", ""),
        ("https://evil.example/", ""),
    ],
)
async def test_a_sign_in_lands_only_on_a_path_of_this_site(
    test_client: TestClient, test_session: TestSession, provider: _Provider, route: str, lands: str
):
    """Audit finding S2: the remembered route is appended to `URL_BASE`, so a
    route that is not a local path would move the HOST (an open redirect)."""
    import base64

    user = await _account(test_session)
    provider.email = user.email
    encoded = base64.urlsafe_b64encode(route.encode()).decode().rstrip("=")
    start = await test_client.get("/login/oidc", params={"route": encoded})
    assert start.status_code == 302, start.text
    state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
    answer = await test_client.get(
        "/login/mit/callback",
        params={"code": "the-code", "state": state},
        cookies={"state": start.cookies["state"]},
    )
    assert answer.status_code == 307, answer.text
    assert answer.headers["location"] == auth.base_uri + lands
