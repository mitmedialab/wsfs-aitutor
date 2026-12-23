"""An LMS in memory, for the tests: it signs id_tokens and publishes its keys.

Written apart from the tool's own key code (`lti/keys.py`) on purpose, so a
mistake there cannot be agreed with here. Everything in it is made up.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import time
import uuid
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from jose import jwt

from lti.keys import KeysetUnavailable, PlatformKeys

LTI = "https://purl.imsglobal.org/spec/lti/claim/"
LEARNER = "http://purl.imsglobal.org/vocab/lis/v2/membership#Learner"
INSTRUCTOR = "http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor"
TEACHING_ASSISTANT = "http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant"


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _int(number: int) -> str:
    return _b64(number.to_bytes((number.bit_length() + 7) // 8, "big"))


class Signer:
    def __init__(self, kid: str):
        self.kid = kid
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.pem = self.key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        ).decode()
        self.public_pem = self.key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        numbers = self.key.public_key().public_numbers()
        self.jwk = {"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256", "n": _int(numbers.n), "e": _int(numbers.e)}


class MockPlatform:
    """One LMS. Each is its own (issuer, person, email), so tests that share a
    database do not meet each other's rows."""

    client_id = "tool-client-1"
    deployment = "deployment-1"

    def __init__(self):
        self.suffix = uuid.uuid4().hex[:8]
        self.issuer = f"https://lms-{self.suffix}.example.edu"
        self.auth_url = f"{self.issuer}/auth"
        self.jwks_url = f"{self.issuer}/.well-known/jwks.json"
        self.sub = f"lms-user-{self.suffix}"
        self.email = f"ada-{self.suffix}@example.edu"
        self.signer = Signer("platform-key-1")
        self.published_signers = [self.signer]
        self.fetches = 0
        self.clock = 0.0
        self.down = False
        """Its keyset can't be had."""
        self.fetch_gate: asyncio.Event | None = None
        """Set, a fetch waits for it: to have several launches want one at once."""
        self.extra: list[dict[str, Any]] = []
        """Published beside its signers' keys."""

    async def fetch(self, url: str) -> dict[str, Any]:
        assert url == self.jwks_url, url
        self.fetches += 1
        if self.fetch_gate is not None:
            await self.fetch_gate.wait()
        if self.down:
            raise KeysetUnavailable("down")
        return {"keys": [signer.jwk for signer in self.published_signers] + self.extra}

    def keys(self) -> PlatformKeys:
        return PlatformKeys(fetch=self.fetch, clock=lambda: self.clock)

    def claims(self, login_nonce: str, **changes: Any) -> dict[str, Any]:
        issued_at = int(time.time())
        claims: dict[str, Any] = {
            "iss": self.issuer,
            "aud": self.client_id,
            "sub": self.sub,
            "iat": issued_at,
            "exp": issued_at + 300,
            "nonce": login_nonce,
            "email": self.email,
            "name": "Ada Example",
            LTI + "deployment_id": self.deployment,
            LTI + "message_type": "LtiResourceLinkRequest",
            LTI + "version": "1.3.0",
            LTI + "resource_link": {"id": "link-7", "title": "Week 1"},
            LTI + "target_link_uri": "https://tool.example.org/lti/launch",
            LTI + "roles": [LEARNER],
            LTI + "context": {"id": "course-101", "title": "Intro to Programming", "label": "CS101"},
            LTI + "custom": {"activity": "week-1-python"},
        }
        for name, value in changes.items():
            if value is DROP:
                claims.pop(name, None)
            else:
                claims[name] = value
        return claims

    def token(
        self, login_nonce: str, *, signer: Signer | None = None, headers: dict | None = None, **changes: Any
    ) -> str:
        signer = signer or self.signer
        return jwt.encode(
            self.claims(login_nonce, **changes),
            signer.pem,
            algorithm="RS256",
            headers={"kid": signer.kid, **(headers or {})},
        )

    def unsigned(self, nonce: str) -> str:
        """`alg: none`, the oldest trick."""
        header = _b64(json.dumps({"alg": "none", "kid": self.signer.kid}).encode())
        return f"{header}.{_b64(json.dumps(self.claims(nonce)).encode())}."

    def hmac_with_public_key(self, nonce: str) -> str:
        """HS256, keyed with the platform's PUBLIC key: algorithm confusion."""
        header = _b64(json.dumps({"alg": "HS256", "typ": "JWT", "kid": self.signer.kid}).encode())
        body = _b64(json.dumps(self.claims(nonce)).encode())
        mac = hmac.new(self.signer.public_pem, f"{header}.{body}".encode(), hashlib.sha256).digest()
        return f"{header}.{body}.{_b64(mac)}"


class _Drop:
    def __repr__(self) -> str:
        return "DROP"


DROP = _Drop()
"""Pass as a claim's value to leave the claim out."""


def claim(name: str) -> str:
    """An LTI claim's full name."""
    return LTI + name


def claims(**changes: Any) -> dict[str, Any]:
    """Changes to claims, by their short names, to pass to `token` as
    `**claims(roles=[...])`. A dict of `Any`, so a type checker does not take
    one of them for `token`'s own `signer` or `headers`."""
    return {claim(name): value for name, value in changes.items()}
