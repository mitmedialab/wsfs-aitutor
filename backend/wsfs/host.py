"""The documents' host: the Node service (`hocuspocus/`) that every browser with
a file open is connected to.

It merges what people type and passes it on, and it alone reads Yjs. Here is how
this backend asks it for something, and how a browser is let in:

  pull        a save brought something the host may not have, or something
              was written whole over a file that has a document
  close       somebody lost access, or a document is over

`HOCUSPOCUS_URL` is where it is, and `HOCUSPOCUS_SECRET` is what the two know
each other by, and what a browser's token is signed with. What the host asks of
this backend is in `routes/internal_documents.py`.

THE HOST MAY BE AWAY, and nothing here waits for it. What was typed is stored
here first, and so is what a program, the tutor or a restored version wrote over
a file that people have open: the host comes for both (`documents.list_waiting`)
and asks what such a write changes in the document as it is by then (`POST
/internal/merge`). Nothing is asked of it inside a unit of work. `HostAway` is
only what an errand that didn't reach it is logged as.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import time
from base64 import urlsafe_b64encode
from collections.abc import Coroutine, Sequence
from typing import Any, Protocol, final
from uuid import UUID

import httpx
from pydantic import BaseModel

from .models import Waiting

_log = logging.getLogger(__name__)

WAIT_SECONDS = 5.0
"""How long it is waited for. Nobody holds a workspace meanwhile."""

TOKEN_SECONDS = 10 * 60
"""How long a browser may be in a room with one token. The host disconnects it
then, and it comes back with another, if its person still may: `close` is only
sooner, and nothing hangs on its being heard."""


def name_room(entry: UUID, document: UUID) -> str:
    """The room of the file `entry` while its document is `document`."""
    return f"{entry}-{document}"


def read_room(room: str) -> tuple[UUID, UUID]:
    """The file and the document whose room this is. Raises `ValueError` for
    what `name_room` doesn't make."""
    entry, document = UUID(room[:36]), UUID(room[37:])
    if name_room(entry, document) != room:
        raise ValueError("not a room's name")
    return entry, document


class HostAway(Exception):
    """The host could not be told. It finds what waits for it by itself."""


class HandedIn(BaseModel):
    """What waits for the host to make it of a document (`models.DocumentUpdate`)."""

    id: int
    """Rising: the order to take them in."""
    key: UUID
    """What the host names it by when it stores a state that has it."""
    kind: Waiting = Waiting.UPDATE
    update: str | None = None
    """Of an `update`: a Yjs update, in base64, that a browser brought with a save."""
    base: UUID | None = None
    """Of a `write`: the version that it was written over."""
    after: UUID | None = None
    """Of a `write`: the version that was written whole over the file. The host
    asks what that changes in the document as it is now (`POST
    /internal/merge`)."""


class StoredDocument(BaseModel):
    """A document as it is stored here."""

    state: str | None
    """All of it as one Yjs update, in base64. Null until the host has stored one."""
    seed: str | None
    """While there is no `state`: the text it begins with."""
    revision: int
    updates: list[HandedIn]
    includes: UUID | None = None
    """The newest version of the file's text that the document includes, once
    it has `state` and every update listed here (`documents.find_included`).
    Null for a deleted file."""


class PlacedEdit(BaseModel):
    """At `at`, `remove` goes and `insert` comes. Counted in UTF-16 units, as
    Yjs and every browser do. What `POST /internal/merge` answers."""

    at: int
    remove: int
    insert: str


class IHost(Protocol):
    """What the documents' host is told, after a commit (`Errands`). Either
    may raise `HostAway`."""

    async def pull(self, room: str) -> None:
        """Have the host come for what is waiting for it."""
        ...

    async def close(self, room: str, user: UUID | None) -> None:
        """Disconnect this person, who may no longer be there, or everybody."""
        ...


@final
class Host:
    """The host, asked over HTTP."""

    def __init__(self, url: str, secret: str, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._client = httpx.AsyncClient(
            base_url=url,
            headers={"Authorization": f"Bearer {secret}"},
            timeout=WAIT_SECONDS,
            transport=transport,
        )

    async def pull(self, room: str) -> None:
        _ = await self._ask(room, "pull", {})

    async def close(self, room: str, user: UUID | None) -> None:
        _ = await self._ask(room, "close", {"user": None if user is None else str(user)})

    async def _ask(self, room: str, what: str, asked: dict[str, Any]) -> httpx.Response:
        """Anything but a yes is `HostAway`."""
        path = f"/documents/{room}/{what}"
        try:
            answer = await self._client.post(path, json=asked)
        except httpx.TransportError as problem:
            raise HostAway(f"{path}: {problem!r}") from problem
        if not answer.is_success:
            raise HostAway(f"{path}: {answer.status_code}")
        return answer


@final
class Errands:
    """What the host is told, which nobody waits for. A pull only saves time,
    and one that doesn't reach it isn't tried again: that the host owes the
    document a look is stored with what made it so (`documents.owe`), and the
    host asks for all it owes until it owes nothing."""

    def __init__(self, host: IHost, *, pauses: Sequence[float] = (2, 10, 30)) -> None:
        self._host = host
        self._pauses = pauses
        """How long to leave between tries of `close`."""
        self._running: set[asyncio.Task[None]] = set()

    def pull(self, room: str) -> None:
        self._start(self._pull(room))

    def close(self, room: str, user: UUID | None = None) -> None:
        self._start(self._close(room, user))

    def _start(self, errand: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(errand)
        self._running.add(task)
        task.add_done_callback(self._running.discard)

    async def _pull(self, room: str) -> None:
        try:
            await self._host.pull(room)
        except HostAway as problem:
            _log.warning("the documents' host will come for this later: %s", problem)

    async def _close(self, room: str, user: UUID | None) -> None:
        for pause in (*self._pauses, None):
            try:
                return await self._host.close(room, user)
            except HostAway as problem:
                _log.warning("the documents' host was not told to close a room: %s", problem)
            if pause is not None:
                await asyncio.sleep(pause)

    async def wait_until_done(self) -> None:
        """For shutdown, which doesn't wait long, and for tests."""
        if self._running:
            _ = await asyncio.wait(self._running, timeout=WAIT_SECONDS)


implementations: list[type[IHost]] = [Host]
"""Listed so that the type checker holds them to `IHost`."""


def read_secret() -> str:
    """`HOCUSPOCUS_SECRET`. Raises without it: anybody could open any file."""
    secret = os.environ.get("HOCUSPOCUS_SECRET")
    if not secret:
        raise RuntimeError("HOCUSPOCUS_SECRET is not set (see .env.example)")
    return secret


def from_environment() -> IHost:
    """The host that the environment names. Connects to nothing yet."""
    return Host(os.environ.get("HOCUSPOCUS_URL") or "http://hocuspocus:1234", read_secret())


def is_the_host(authorization: str | None) -> bool:
    """Whether a request with this `Authorization` header comes from the host."""
    return authorization is not None and hmac.compare_digest(authorization.encode(), f"Bearer {read_secret()}".encode())


def sign_token(
    room: str, user: UUID, *, writable: bool, secret: str | None = None, expires: int | None = None
) -> str:
    """What a browser shows the host to join this one room, as this person, and
    to change it only if `writable`. `secret` and `expires` are the
    environment's and `TOKEN_SECONDS` from now, unless somebody who writes an
    example down says them (`scripts/write_backend_shapes.py`)."""
    says = json.dumps(
        {
            "room": room,
            "user": str(user),
            "write": writable,
            "exp": int(time.time()) + TOKEN_SECONDS if expires is None else expires,
        }
    )
    said = _encode(says.encode())
    return f"{said}.{_encode(hmac.digest((secret or read_secret()).encode(), said.encode(), hashlib.sha256))}"


def _encode(data: bytes) -> str:
    return urlsafe_b64encode(data).decode().rstrip("=")
