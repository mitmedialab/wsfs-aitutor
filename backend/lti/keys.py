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

import asyncio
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
from sqlmodel import col, func, select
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
    """A new 2048-bit RSA private key, as unencrypted PKCS#8 PEM."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()


async def tool_private_pem(session: AsyncSession) -> str:
    """This tool's private key: `LTI_PRIVATE_KEY`, or the one kept here."""
    env_pem = os.environ.get("LTI_PRIVATE_KEY", "").strip()
    if env_pem:
        # A PEM in a one-line env file arrives with its newlines escaped.
        return env_pem.replace("\\n", "\n")
    def first():
        return select(LtiToolKey).order_by(col(LtiToolKey.created_at))

    key_row = (await session.exec(first())).first()
    if key_row is not None:
        return key_row.private_pem
    # Made once, under a lock: two processes starting together would each
    # make one, and publish whichever they made.
    await session.exec(select(func.pg_advisory_xact_lock(func.hashtextextended("lti-tool-key", 0))))
    key_row = (await session.exec(first())).first()
    if key_row is None:
        pem = new_private_pem()
        key_row = LtiToolKey(kid=public_jwk(pem)["kid"], private_pem=pem)
        session.add(key_row)
    pem = key_row.private_pem
    await session.commit()
    return pem


async def tool_jwks(session: AsyncSession) -> dict[str, list[dict[str, str]]]:
    """This tool's public key set, as `/lti/jwks.json` serves it. May make
    and commit the key (`tool_private_pem`)."""
    return {"keys": [public_jwk(await tool_private_pem(session))]}


class KeysetUnavailable(Exception):
    """A platform's keyset could not be had: unreachable, refused, or not a keyset."""


FETCH_SECONDS = 5
"""The longest a launch waits on a platform's keyset."""

KEYSET_BYTES = 256 * 1024
"""The most of one that is read. A keyset is a few kilobytes."""


async def _fetch(url: str) -> dict[str, Any]:
    """The keyset at `url`, exactly there: redirects are not followed, since
    the address an admin registered is the one trusted to publish the keys."""
    try:
        async with httpx.AsyncClient(timeout=FETCH_SECONDS, follow_redirects=False) as client:
            async with client.stream("GET", url, headers={"Accept": "application/json"}) as response:
                if response.status_code != 200:
                    raise KeysetUnavailable(f"answered {response.status_code}")
                body = b""
                async for chunk in response.aiter_bytes():
                    body += chunk
                    if len(body) > KEYSET_BYTES:
                        raise KeysetUnavailable("too large to be a keyset")
        keyset = json.loads(body)
    except httpx.HTTPError as error:
        raise KeysetUnavailable(type(error).__name__) from error
    except ValueError as error:
        raise KeysetUnavailable("not JSON") from error
    if not isinstance(keyset, dict):
        raise KeysetUnavailable("not a keyset")
    return keyset


class PlatformKeys:
    """The platforms' published keys, fetched as needed and kept a while.

    One keyset is fetched once at a time, however many launches want it, and
    a fetch that failed is not tried again for `REFETCH_SECONDS`: a platform
    that is down, or slow, costs launches a refusal rather than a wait each.
    """

    def __init__(
        self,
        fetch: Callable[[str], Awaitable[dict[str, Any]]] = _fetch,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.fetch = fetch
        self.clock = clock
        self._cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._failures: dict[str, float] = {}
        self._fetching: dict[str, asyncio.Future[list[dict[str, Any]]]] = {}

    async def _refresh(self, url: str) -> list[dict[str, Any]]:
        try:
            keyset = await self.fetch(url)
            if not isinstance(keyset, dict):
                raise KeysetUnavailable("not a keyset")
        except KeysetUnavailable:
            self._failures[url] = self.clock()
            raise
        keys = keyset.get("keys")
        keys = [key for key in keys if isinstance(key, dict)] if isinstance(keys, list) else []
        self._cache[url] = (self.clock(), keys)
        self._failures.pop(url, None)
        return keys

    async def _keys(self, url: str, fresh: bool) -> list[dict[str, Any]]:
        cache_entry = self._cache.get(url)
        if cache_entry is not None and not fresh and self.clock() - cache_entry[0] < KEEP_SECONDS:
            return cache_entry[1]
        last_failure = self._failures.get(url)
        if last_failure is not None and self.clock() - last_failure < REFETCH_SECONDS:
            raise KeysetUnavailable("it failed moments ago")
        fetching = self._fetching.get(url)
        if fetching is None:
            fetching = asyncio.ensure_future(self._refresh(url))
            self._fetching[url] = fetching
            fetching.add_done_callback(lambda _: self._fetching.pop(url, None))
        # Shielded: one launch giving up does not cancel the others' fetch.
        return await asyncio.shield(fetching)

    async def key(self, url: str, kid: str) -> dict[str, Any] | None:
        """The platform's key named `kid`, or None if it publishes none.
        `KeysetUnavailable` if its keyset could not be had."""

        def find_named(keys: list[dict[str, Any]]):
            return next((key for key in keys if key.get("kid") == kid), None)

        match = find_named(await self._keys(url, fresh=False))
        if match is not None:
            return match
        cache_entry = self._cache.get(url)
        if cache_entry is not None and self.clock() - cache_entry[0] < REFETCH_SECONDS:
            return None
        return find_named(await self._keys(url, fresh=True))


platform_keys = PlatformKeys()
"""The one cache the routes use. Tests make their own."""
