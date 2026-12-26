"""Liveblocks (https://liveblocks.io), hosted: `COLLABORATION=liveblocks` with
`LIVEBLOCKS_SECRET_KEY`.

  create    POST /v2/rooms?idempotent=true   {"id": room, ...}
  document  GET  /v2/rooms/{room}/ydoc-binary
  send      PUT  /v2/rooms/{room}/ydoc       the update's bytes
  token     POST /v2/authorize-user          one user, one room
"""

from __future__ import annotations

import asyncio
from typing import final

import httpx

from .asking import REFUSED, ask
from .protocol import RefusedUpdate

API = "https://api.liveblocks.io"


READ_ONLY = ["room:read", "room:presence:write"]
"""Liveblocks' `READ_ACCESS`: see the room and who is in it, change nothing."""


@final
class Liveblocks:
    """An `ICollaboration` over Liveblocks' REST API, in plain HTTP.

    Not through the published SDK: it checks the shape of the secret before
    sending anything, which rules out a proxy's secret. `transport` replaces
    the network, for tests. Every method raises `ServiceAway` when Liveblocks
    can't be reached, and `RuntimeError` when it answers any other 4xx or 5xx,
    but for `document`, which reads a 404 as an empty room, and `send`, which
    raises `RefusedUpdate` for an update it won't take.

    ONE CLIENT, KEPT, rather than one per call. A fresh `httpx.AsyncClient`
    builds an SSL context (~20 ms of CPU, on the event loop) and opens a new
    TCP + TLS connection -- per call, and setting up one file's room is three
    calls. Measured on a 29-file problem set: 87 calls averaging 0.6 s each,
    against ~0.03 s on a reused connection.
    """

    def __init__(self, secret: str, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._headers = {"Authorization": f"Bearer {secret}"}
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def _connection(self) -> httpx.AsyncClient:
        """The kept client, made on first use.

        LAZILY, AND PER EVENT LOOP. This object is built at import, before any
        loop runs, and an httpx client's connections belong to the loop that
        opened them -- so it is made inside the first call, and made again if
        a later call arrives on a different loop (each test gets its own). The
        abandoned one is not closed: its loop is gone, and closing it would
        mean awaiting on a loop that cannot run.
        """
        loop = asyncio.get_running_loop()
        if self._client is None or self._client.is_closed or self._loop is not loop:
            self._client = httpx.AsyncClient(
                base_url=API,
                timeout=20,
                transport=self._transport,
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
        """Nobody may enter by default: a browser's token names the room and
        what it may do there. With a default of `room:write`, whoever had the
        project's public key could have opened any file."""
        await self._send(
            "POST",
            "/v2/rooms?idempotent=true",
            json={"id": room, "defaultAccesses": []},
        )

    async def document(self, room: str) -> bytes:
        """The room's whole document, as one Yjs update.

        A room nobody has made yet reads as nothing (404). Any other failure
        raises `RuntimeError`: read as empty, it would pass for an empty room
        (`test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`)."""
        answer = await self._ask("GET", f"/v2/rooms/{room}/ydoc-binary")
        if answer.status_code == 404:
            return b""
        if answer.status_code != 200:
            raise RuntimeError(f"liveblocks read of {room}: {answer.status_code} {answer.text[:200]}")
        return answer.content

    async def send(self, room: str, update: bytes) -> None:
        path = f"/v2/rooms/{room}/ydoc"
        headers = {"content-type": "application/octet-stream"}
        answer = await self._ask("PUT", path, content=update, headers=headers)
        if answer.status_code in REFUSED:
            raise RefusedUpdate(f"liveblocks {path}: {answer.status_code} {answer.text[:200]} ({len(update)} bytes)")
        self._raise_unless_done(answer)

    async def token(self, user: str, room: str, *, writable: bool = True) -> str:
        """A token for one person in one room, for the browser's provider.

        That room only: write access, or with `writable=False` read access
        and presence (Liveblocks' own read-only set), so the room refuses the
        browser's changes. Who may have which is the caller's decision
        (`routes/collaboration.py`)."""
        permissions = ["*:write"] if writable else READ_ONLY
        answer = await self._ask(
            "POST",
            "/v2/authorize-user",
            json={"userId": user, "userInfo": {}, "permissions": {room: permissions}},
        )
        if answer.status_code != 200:
            raise RuntimeError(f"liveblocks token: {answer.status_code} {answer.text}")
        return answer.json()["token"]

    async def _ask(self, method: str, path: str, **carrying) -> httpx.Response:
        headers = {**self._headers, **carrying.pop("headers", {})}
        return await ask(self._connection(), method, path, headers=headers, **carrying)

    async def _send(self, method: str, path: str, **carrying) -> None:
        self._raise_unless_done(await self._ask(method, path, **carrying))

    @staticmethod
    def _raise_unless_done(answer: httpx.Response) -> None:
        if answer.status_code >= 400:
            request = answer.request
            raise RuntimeError(f"liveblocks {request.method} {request.url.path}: {answer.status_code} {answer.text}")
