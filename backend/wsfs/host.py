"""The documents' host: the Node service (`hocuspocus/`) that every browser with
a file open is connected to.

It merges what people type and passes it on, and it alone reads Yjs. Here is how
this backend asks it for something, and how a browser is let in:

  read, edit  a program, the tutor or a restored version writes a file that
              people may be typing in (`service._merge_with_document`)
  pull        a save brought something the host may not have
  close       somebody lost access, or a document is over

`HOCUSPOCUS_URL` is where it is, and `HOCUSPOCUS_SECRET` is what the two know
each other by, and what a browser's token is signed with. What the host asks of
this backend is in `routes/internal_documents.py`.

THE HOST MAY BE AWAY. No save needs it: what was typed is stored here first, and
the host comes for it (`documents.list_waiting`). Only a write from outside to a
file with a document can't be made without it: that raises `HostAway`, and
nothing of the write is stored here. If it was the answer that didn't come, the
document may have it all the same, and then so has the file a moment later.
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
from pydantic import BaseModel, ValidationError

_log = logging.getLogger(__name__)

WAIT_SECONDS = 5.0
"""How long it is waited for. The workspace is held meanwhile, and for less than
`limits.IDLE_TIMEOUT`."""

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
    """The host could not be asked, or could not do it just now. Asking again
    later is right."""


class HandedIn(BaseModel):
    """What a browser brought with a save, which the host has not said it has."""

    id: int
    update: str
    """A Yjs update, in base64."""
    user: UUID


class StoredDocument(BaseModel):
    """A document as it is stored here."""

    state: str | None
    """All of it as one Yjs update, in base64. Null until the host has stored one."""
    seed: str | None
    """While there is no `state`: the text it begins with."""
    revision: int
    updates: list[HandedIn]


class LiveDocument(BaseModel):
    """A document as people see it at this moment."""

    text: str
    state: str
    """What `edit` is to be told, for the edits to be placed in this text."""


class PlacedEdit(BaseModel):
    """At `at`, `remove` goes and `insert` comes. Counted in UTF-16 units, as
    Yjs and every browser do."""

    at: int
    remove: int
    insert: str


class EditedDocument(BaseModel):
    """A document once edits were made in it. It has not been stored yet."""

    state: str
    text: str
    revision: int
    absorbed: int | None = None
    """The newest `HandedIn` that it has."""


class IHost(Protocol):
    """What is asked of the documents' host. Every one of them may raise
    `HostAway`."""

    async def read(self, room: str, document: StoredDocument) -> LiveDocument:
        """What the document says now. The host takes `document` as what is
        stored, and doesn't ask: only the caller's own transaction may see it."""
        ...

    async def edit(self, room: str, id: UUID, state: str, edits: Sequence[PlacedEdit], user: UUID) -> EditedDocument:
        """Make these edits, none of which overlap, in the document as `read`
        gave it. What was typed since is kept.

        `id` is the write's transaction. One that the host has made already
        changes nothing: its answer was lost, or the write it was part of
        wasn't stored, and what people typed in it since would be there twice."""
        ...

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

    async def read(self, room: str, document: StoredDocument) -> LiveDocument:
        answer = await self._ask(room, "read", {"document": document.model_dump(mode="json")})
        return _read(LiveDocument, answer)

    async def edit(self, room: str, id: UUID, state: str, edits: Sequence[PlacedEdit], user: UUID) -> EditedDocument:
        asked = {"id": str(id), "state": state, "edits": [edit.model_dump() for edit in edits], "user": str(user)}
        answer = await self._ask(room, "edit", asked)
        return _read(EditedDocument, answer)

    async def pull(self, room: str) -> None:
        _ = await self._ask(room, "pull", {})

    async def close(self, room: str, user: UUID | None) -> None:
        _ = await self._ask(room, "close", {"user": None if user is None else str(user)})

    async def _ask(self, room: str, what: str, asked: dict[str, Any]) -> httpx.Response:
        """Anything but a yes is `HostAway`: whoever asked keeps what they had
        to say, and says it again."""
        path = f"/documents/{room}/{what}"
        try:
            answer = await self._client.post(path, json=asked)
        except httpx.TransportError as problem:
            raise HostAway(f"{path}: {problem!r}") from problem
        if not answer.is_success:
            raise HostAway(f"{path}: {answer.status_code}")
        return answer


def _read[Said: BaseModel](kind: type[Said], answer: httpx.Response) -> Said:
    try:
        return kind.model_validate_json(answer.content)
    except ValidationError as problem:
        raise HostAway(f"{answer.url.path} answered what isn't a {kind.__name__}") from problem


@final
class Unreachable:
    """The host, for the rest of a unit of work that found it away. Asking again
    for each file would hold the workspace `WAIT_SECONDS` longer every time."""

    def __init__(self, problem: HostAway) -> None:
        self._problem = problem

    async def read(self, room: str, document: StoredDocument) -> LiveDocument:
        raise HostAway(f"{room}: not asked, after {self._problem}")

    async def edit(self, room: str, id: UUID, state: str, edits: Sequence[PlacedEdit], user: UUID) -> EditedDocument:
        raise HostAway(f"{room}: not asked, after {self._problem}")

    async def pull(self, room: str) -> None:
        raise HostAway(f"{room}: not asked, after {self._problem}")

    async def close(self, room: str, user: UUID | None) -> None:
        raise HostAway(f"{room}: not asked, after {self._problem}")


@final
class Errands:
    """What the host is told, which nobody waits for. A pull that doesn't reach
    it isn't tried again: the host asks what is waiting."""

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


implementations: list[type[IHost]] = [Host, Unreachable]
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


def sign_token(room: str, user: UUID, *, writable: bool) -> str:
    """What a browser shows the host to join this one room, as this person, and
    to change it only if `writable`."""
    says = json.dumps(
        {"room": room, "user": str(user), "write": writable, "exp": int(time.time()) + TOKEN_SECONDS}
    )
    said = _encode(says.encode())
    return f"{said}.{_encode(hmac.digest(read_secret().encode(), said.encode(), hashlib.sha256))}"


def _encode(data: bytes) -> str:
    return urlsafe_b64encode(data).decode().rstrip("=")
