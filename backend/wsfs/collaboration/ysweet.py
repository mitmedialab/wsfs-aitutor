"""Y-Sweet (https://github.com/jamsocket/y-sweet), over its document API.

A Yjs server that can be self-hosted: `COLLABORATION=y-sweet` with
`Y_SWEET_CONNECTION_STRING`, which is what the server prints when it starts
(`ys://127.0.0.1:8080`, or `ys://<key>@host:port` once it has an auth key;
`yss://` for TLS). Checked against y-sweet 0.9.1:

  create    POST /doc/new           {"docId": room}   (succeeds if it exists)
  document  GET  /doc/{room}/as-update                 (an empty doc reads as
                                                        an empty update)
  send      POST /doc/{room}/update   the update's bytes
  token     POST /doc/{room}/auth   {"authorization": "full"} -> a client token
                                    for `@y-sweet/client` in the browser

ONE CLIENT, KEPT, per event loop, exactly as `Liveblocks` keeps its own.
"""

from __future__ import annotations

import asyncio
from typing import Any, final
from urllib.parse import unquote, urlsplit, urlunsplit

import httpx


def parse_connection_string(connection: str) -> tuple[str, str | None]:
    """`ys://[key@]host:port[/path]` -> (http base URL, key or None).

    `yss://` is the same over TLS; a plain `http(s)://` URL is taken as it is.
    """
    parts = urlsplit(connection)
    scheme = {"ys": "http", "yss": "https"}.get(parts.scheme, parts.scheme)
    if scheme not in ("http", "https"):
        raise ValueError(
            "Y_SWEET_CONNECTION_STRING should look like ys://host:port or "
            "yss://key@host"
        )
    key = unquote(parts.username) if parts.username else None
    host = parts.hostname or ""
    netloc = f"{host}:{parts.port}" if parts.port else host
    return urlunsplit((scheme, netloc, parts.path.rstrip("/"), "", "")), key


@final
class YSweet:
    """An `ICollaboration` over a Y-Sweet server's document API.

    `connection` is a `Y_SWEET_CONNECTION_STRING` (see
    `parse_connection_string`). `transport` replaces the network, for tests.
    Every method raises `RuntimeError` when Y-Sweet answers 4xx or 5xx,
    except `document`, which reads such an answer as an empty room.
    """

    def __init__(
        self, connection: str, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._base, key = parse_connection_string(connection)
        self._headers = {"Authorization": f"Bearer {key}"} if key else {}
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def _connection(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if self._client is None or self._client.is_closed or self._loop is not loop:
            self._client = httpx.AsyncClient(
                base_url=self._base,
                timeout=20,
                transport=self._transport,
                headers=self._headers,
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=20),
            )
            self._loop = loop
        return self._client

    async def aclose(self) -> None:
        """Close the kept connection. The next call opens a new one."""
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    async def create(self, room: str) -> None:
        await self._send("POST", "/doc/new", json={"docId": room})

    async def document(self, room: str) -> bytes:
        """The room's whole document, as one Yjs update.

        A room nobody has made or written to reads as nothing (404, or an
        empty update). Any other failure raises `RuntimeError`: read as
        empty, it would pass for an empty room
        (`test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`)."""
        answer = await self._connection().get(f"/doc/{room}/as-update")
        if answer.status_code == 404:
            return b""
        if answer.status_code != 200:
            raise RuntimeError(f"y-sweet read of {room}: {answer.status_code} {answer.text[:200]}")
        return b"" if answer.content == b"\x00\x00" else answer.content

    async def send(self, room: str, update: bytes) -> None:
        await self._send(
            "POST",
            f"/doc/{room}/update",
            content=update,
            headers={"content-type": "application/octet-stream"},
        )

    async def token(self, room: str, *, writable: bool = True) -> dict[str, Any]:
        """A client token for this one room, for the browser's provider.

        Full access, or with `writable=False` read-only: the server refuses
        that browser's updates. Who may have which is the caller's decision
        (`routes/collaboration.py`)."""
        answer = await self._send(
            "POST",
            f"/doc/{room}/auth",
            json={"authorization": "full" if writable else "read-only"},
        )
        return answer.json()

    async def _send(self, method: str, path: str, **carrying) -> httpx.Response:
        answer = await self._connection().request(method, path, **carrying)
        if answer.status_code >= 400:
            raise RuntimeError(
                f"y-sweet {method} {path}: {answer.status_code} {answer.text}"
            )
        return answer
