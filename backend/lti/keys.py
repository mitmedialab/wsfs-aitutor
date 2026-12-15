"""Keys: this tool's own, and each platform's.

THE TOOL'S KEY is published at `/lti/jwks.json`, which every LMS's
registration form asks for. A resource-link launch never uses it -- the tool
signs nothing in one -- but Deep Linking and the LTI services do, and an LMS
may refuse a registration without a keyset that answers. It comes from
`LTI_PRIVATE_KEY` (a PEM) when that is set. Otherwise one is made on first use
and kept in `lti_tool_keys`, so it survives a restart and every process
publishes the same one.

A PLATFORM'S KEYS are fetched from its `jwks_url` and kept a few minutes. A
token signed with a key not among them makes one fresh fetch, no more often
than `REFETCH_SECONDS`, for a platform that has just rotated its key.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from lti.models import LtiToolKey

KEEP_SECONDS = 600
"""How long a platform's keyset is used before it is fetched again."""

REFETCH_SECONDS = 30
"""The least time between two fetches of one keyset for an unknown `kid`."""


def _b64(number: int) -> str:
    raw = number.to_bytes((number.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def public_jwk(private_pem: str) -> dict[str, str]:
    """The public half of a PEM private key, as a JWK with its `kid`."""
    key = serialization.load_pem_private_key(private_pem.encode(), password=None)
    if not isinstance(key, rsa.RSAPrivateKey):
        raise ValueError("LTI_PRIVATE_KEY must be an RSA key")
    numbers = key.public_key().public_numbers()
    jwk = {"e": _b64(numbers.e), "kty": "RSA", "n": _b64(numbers.n)}
    # RFC 7638: the SHA-256 of the required members, in this order, compact.
    thumbprint = hashlib.sha256(json.dumps(jwk, separators=(",", ":")).encode()).digest()
    kid = base64.urlsafe_b64encode(thumbprint).rstrip(b"=").decode()
    return {**jwk, "kid": kid, "alg": "RS256", "use": "sig"}


def new_private_pem() -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()


async def tool_private_pem(session: AsyncSession) -> str:
    """This tool's private key: `LTI_PRIVATE_KEY`, or the one kept here."""
    given = os.environ.get("LTI_PRIVATE_KEY", "").strip()
    if given:
        # A PEM in a one-line env file arrives with its newlines escaped.
        return given.replace("\\n", "\n")
    kept = (
        await session.exec(select(LtiToolKey).order_by(col(LtiToolKey.created_at)))
    ).first()
    if kept is None:
        pem = new_private_pem()
        session.add(LtiToolKey(kid=public_jwk(pem)["kid"], private_pem=pem))
        try:
            await session.commit()
        except Exception:  # noqa: BLE001 -- another process made one first
            await session.rollback()
        kept = (
            await session.exec(select(LtiToolKey).order_by(col(LtiToolKey.created_at)))
        ).first()
        assert kept is not None
    return kept.private_pem


async def tool_jwks(session: AsyncSession) -> dict[str, list[dict[str, str]]]:
    return {"keys": [public_jwk(await tool_private_pem(session))]}


async def _fetch(url: str) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=10, follow_redirects=True) as client:
        response = await client.get(url, headers={"Accept": "application/json"})
        response.raise_for_status()
        return response.json()


class PlatformKeys:
    """The platforms' published keys, fetched as needed and kept a while."""

    def __init__(
        self,
        fetch: Callable[[str], Awaitable[dict[str, Any]]] = _fetch,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.fetch = fetch
        self.clock = clock
        self._kept: dict[str, tuple[float, list[dict[str, Any]]]] = {}

    async def _keys(self, url: str, fresh: bool) -> list[dict[str, Any]]:
        kept = self._kept.get(url)
        if kept is not None and not fresh and self.clock() - kept[0] < KEEP_SECONDS:
            return kept[1]
        keys = (await self.fetch(url)).get("keys")
        keys = [key for key in keys if isinstance(key, dict)] if isinstance(keys, list) else []
        self._kept[url] = (self.clock(), keys)
        return keys

    async def key(self, url: str, kid: str) -> dict[str, Any] | None:
        """The platform's key named `kid`, or None if it publishes none."""

        def named(keys: list[dict[str, Any]]):
            return next((key for key in keys if key.get("kid") == kid), None)

        found = named(await self._keys(url, fresh=False))
        if found is not None:
            return found
        kept = self._kept.get(url)
        if kept is not None and self.clock() - kept[0] < REFETCH_SECONDS:
            return None
        return named(await self._keys(url, fresh=True))


platform_keys = PlatformKeys()
"""The one cache the routes use. Tests make their own."""
