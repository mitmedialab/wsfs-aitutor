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
  send      POST /doc/{room}/update   the update's bytes
  token     POST /doc/{room}/auth   {"authorization": "full"} -> a client token
                                    for `@y-sweet/client` in the browser

A ROOM WHOSE FILE IT CAN'T READ, cut short by a power cut or a full disk, is
answered 500 to all of these but the token, for good: it neither repairs the
file nor lets anybody replace it. So that room goes on under another name, in
a new room (`YSweet.begin_anew`), and its file is left as it is. The name is
kept with the room (`Names`), and nobody else needs to know: the browser goes
where its token says.

ONE CLIENT, KEPT, per event loop, exactly as `Liveblocks` keeps its own.
"""

from __future__ import annotations

import asyncio
import logging
from secrets import token_hex
from typing import Any, Protocol, final
from urllib.parse import unquote, urlsplit, urlunsplit

import httpx

from .asking import REFUSED, ServiceAway, ask
from .protocol import RefusedUpdate, UnreadableRoom

_log = logging.getLogger(__name__)

# How often a room that can't be read is looked at again before it is given
# up, and the seconds between.
_LOOKS = 3
_BETWEEN_LOOKS = 0.7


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


class Names(Protocol):
    """The rooms that go on under another name than their own, across restarts."""

    async def read(self) -> dict[str, str]:
        """Every such room, with its name."""
        ...

    async def remember(self, room: str, name: str) -> None: ...


@final
class YSweet:
    """An `ICollaboration` over a Y-Sweet server's document API.

    `connection` is a `Y_SWEET_CONNECTION_STRING` (see
    `parse_connection_string`). `names` is where a room's other name is kept;
    without it, only for as long as this object is. `transport` replaces the
    network, for tests. Every method raises `ServiceAway` when Y-Sweet can't be
    reached, `UnreadableRoom` when it answers 500, and `RuntimeError` at any
    other 4xx or 5xx, but for `document`, which reads a 404 as an empty room,
    and `send`, which raises `RefusedUpdate` for an update it won't take.
    """

    def __init__(
        self,
        connection: str,
        *,
        names: Names | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._names = names
        self._other_names: dict[str, str] | None = None if names else {}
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

    async def _name(self, room: str) -> str:
        """What Y-Sweet knows this room by: nearly always its own id."""
        if self._other_names is None:
            assert self._names is not None
            self._other_names = await self._names.read()
        return self._other_names.get(room, room)

    async def begin_anew(self, room: str) -> None:
        """Have this room go on in a new one, if Y-Sweet really can't read it.

        A 500 is also what it answers for every room while its own store is out
        of reach, or slow to come up, and then it will have them all again. So
        the room has to go on failing while one Y-Sweet never heard of, which
        it looks for in the same store, is read. `ServiceAway` when that isn't
        read either; nothing is changed when the room answers after all.

        Nobody is left behind in the old room: one that anybody is in, Y-Sweet
        holds in memory, and answers for."""
        old, new = await self._name(room), room
        for _ in range(_LOOKS):
            await asyncio.sleep(_BETWEEN_LOOKS)
            new = f"{room}-{token_hex(4)}"
            if (await self._read(new)).status_code != 200:
                raise ServiceAway("y-sweet can read no room")
            if (await self._read(old)).status_code != 500:
                return
        if self._names is not None:
            await self._names.remember(room, new)
        assert self._other_names is not None
        self._other_names[room] = new
        _log.error("room %s: y-sweet can't read what it stored of %s; that is left as it is, and the room goes on in %s", room, old, new)

    async def create(self, room: str) -> None:
        await self._send(room, "POST", "/doc/new", json={"docId": await self._name(room)})

    async def document(self, room: str) -> bytes:
        """The room's whole document, as one Yjs update.

        A room nobody has made or written to reads as nothing (404, or an
        empty update). Any other failure raises `RuntimeError`: read as
        empty, it would pass for an empty room
        (`test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`)."""
        answer = await self._read(await self._name(room))
        if answer.status_code == 404:
            return b""
        self._raise_unless_done(room, answer)
        return b"" if answer.content == b"\x00\x00" else answer.content

    async def _read(self, name: str) -> httpx.Response:
        return await ask(self._connection(), "GET", f"/doc/{name}/as-update")

    async def send(self, room: str, update: bytes) -> None:
        path = f"/doc/{await self._name(room)}/update"
        headers = {"content-type": "application/octet-stream"}
        answer = await ask(self._connection(), "POST", path, content=update, headers=headers)
        if answer.status_code in REFUSED:
            raise RefusedUpdate(f"y-sweet {path}: {answer.status_code} {answer.text[:200]} ({len(update)} bytes)")
        self._raise_unless_done(room, answer)

    async def token(self, room: str, *, writable: bool = True) -> dict[str, Any]:
        """A client token for this one room, for the browser's provider.

        Full access, or with `writable=False` read-only: the server refuses
        that browser's updates. Who may have which is the caller's decision
        (`routes/collaboration.py`)."""
        answer = await self._send(
            room,
            "POST",
            f"/doc/{await self._name(room)}/auth",
            json={"authorization": "full" if writable else "read-only"},
        )
        return answer.json()

    async def _send(self, room: str, method: str, path: str, **carrying) -> httpx.Response:
        answer = await ask(self._connection(), method, path, **carrying)
        self._raise_unless_done(room, answer)
        return answer

    def _raise_unless_done(self, room: str, answer: httpx.Response) -> None:
        if answer.status_code < 400:
            return
        request = answer.request
        message = f"y-sweet {request.method} {request.url.path}: {answer.status_code} {answer.text[:200]}"
        if answer.status_code == 500:
            raise UnreadableRoom(message, lambda: self.begin_anew(room))
        raise RuntimeError(message)
