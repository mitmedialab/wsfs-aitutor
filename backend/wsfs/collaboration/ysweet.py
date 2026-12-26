"""Y-Sweet (https://github.com/jamsocket/y-sweet), over its document API.

A Yjs server that can be self-hosted: `COLLABORATION=y-sweet` with
`Y_SWEET_CONNECTION_STRING`, which is what the server prints when it starts
(`ys://127.0.0.1:8080`, or `ys://<key>@host:port` once it has an auth key;
`yss://` for TLS). Checked against y-sweet 0.9.1:

  create    POST /doc/new           {"docId": room}   (succeeds if it exists)
  document  GET  /doc/{room}/as-update                 (an empty doc reads as
                                                        an empty update, and
                                                        so does one it does
                                                        not have, which this
                                                        makes)
  token     POST /doc/{room}/auth   {"authorization": "full"} -> a client token
                                    for `@y-sweet/client` in the browser

A ROOM WHOSE FILE IT CAN'T READ, cut short by a power cut or a full disk, is
answered 500 to all of these but the token, for good: it neither repairs the
file nor lets anybody replace it. So everybody goes on in the first of its
`_names` that Y-Sweet can read, and the file is left as it is. Nobody else needs
to know: the browser goes where its token says, and what the room held is in the
file's document. Nobody is left behind either: a room that anybody is in, Y-Sweet
holds in memory, and answers for.

ONE CLIENT, KEPT, per event loop, exactly as `Liveblocks` keeps its own.
"""

from __future__ import annotations

import asyncio
from typing import Any, final
from urllib.parse import unquote, urlsplit, urlunsplit

import httpx

from .asking import ServiceAway, ask

def _names(room: str) -> tuple[str, ...]:
    """What Y-Sweet may know this room by: its own name, but for damage."""
    return room, f"{room}-1", f"{room}-2"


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
    Every method raises `ServiceAway` when Y-Sweet can't be reached or can read
    no room, and `RuntimeError` at any other 4xx or 5xx, but for `document`,
    which reads a 404 as an empty room.
    """

    def __init__(self, connection: str, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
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

    async def document(self, room: str) -> bytes:
        """The room's whole document, as one Yjs update.

        A room nobody has made or written to reads as nothing (404, or an
        empty update). Any other failure raises `RuntimeError`: read as
        empty, it would pass for an empty room
        (`test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`)."""
        for name in _names(room):
            answer = await ask(self._connection(), "GET", f"/doc/{name}/as-update")
            if answer.status_code != 500:
                break
        else:
            raise ServiceAway("y-sweet answers 500 for every room")
        if answer.status_code == 404:
            return b""
        self._raise_unless_done(answer)
        return b"" if answer.content == b"\x00\x00" else answer.content

    async def token(self, room: str, *, user: str, writable: bool = True) -> dict[str, Any]:
        """A client token for this one room, for the browser's provider.

        Full access, or with `writable=False` read-only: the server refuses
        that browser's updates. Who may have which is the caller's decision
        (`routes/collaboration.py`).

        The room is made first, which also reads it: nobody is sent to one that
        Y-Sweet can't read."""
        for name in _names(room):
            answer = await ask(self._connection(), "POST", "/doc/new", json={"docId": name})
            if answer.status_code != 500:
                break
        else:
            raise ServiceAway("y-sweet answers 500 for every room")
        self._raise_unless_done(answer)
        body = {"authorization": "full" if writable else "read-only"}
        answer = await ask(self._connection(), "POST", f"/doc/{name}/auth", json=body)
        self._raise_unless_done(answer)
        return {"client_token": answer.json()}

    @staticmethod
    def _raise_unless_done(answer: httpx.Response) -> None:
        if answer.status_code >= 400:
            request = answer.request
            raise RuntimeError(f"y-sweet {request.method} {request.url.path}: {answer.status_code} {answer.text[:200]}")
