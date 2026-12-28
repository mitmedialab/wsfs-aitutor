"""The documents' host, for tests: what `hocuspocus/` does, in a few lines and
with nothing left out that the backend can tell.

It asks the backend as the host does, over the same routes with the same secret
(`routes/internal_documents.py`), and is asked what the host is asked
(`wsfs/host.IHost`). A test can have it away, slow, or started again. Browsers'
sockets are method calls: `join` and `hear`.

`conftest.py` gives every test this one instead of the real one, which has tests
of its own (`hocuspocus/test/`).
"""

from __future__ import annotations

import re
import time
from base64 import b64decode, b64encode
from collections.abc import Sequence
from dataclasses import dataclass, field
from secrets import randbits
from typing import Any
from uuid import UUID

import httpx
from pycrdt import Doc
from pycrdt import Text as SharedText

from wsfs.host import EditedDocument, HandedIn, HostAway, LiveDocument, PlacedEdit, StoredDocument, read_room, read_secret

CONTENT = "content"


async def put_together(entry: UUID, text: str) -> UUID:
    """A version as the host makes one of what people typed: the file's document
    says `text`, and nobody is typing. For tests of whatever reads versions."""
    from sqlmodel import col, select

    from wsfs import main
    from wsfs.backend import get_backend
    from wsfs.models import FileDocument, Head

    backend = get_backend()

    async def head() -> UUID:
        async with backend.database.reading() as session:
            found = (await session.exec(select(Head.content_version).where(col(Head.entry_id) == entry))).one()
            assert found is not None
            return found

    async with backend.database.reading() as session:
        held = await session.get(FileDocument, entry)
    name = (await head()) if held is None else held.name
    _ = await main.load_document(backend, entry, name)
    _ = await main.store_document(
        backend,
        entry,
        name,
        state=b"nobody here reads it",
        text=text,
        revision=1 if held is None else held.revision + 1,
        quiet=True,
        absorbed=None,
    )
    await backend.errands.wait_until_done()
    return await head()

UNSTORABLE = re.compile(r"\r\n?|\x00")


def open_document(*updates: bytes, client: int | None = None) -> Doc[Any]:
    """The document that `updates` make, to be read or typed in."""
    doc: Doc[Any] = Doc(client_id=randbits(32) if client is None else client)
    doc[CONTENT] = SharedText()
    for update in updates:
        doc.apply_update(update)
    return doc


def build_seed(name: UUID, text: str) -> bytes:
    """What everybody makes of a document that is still its text. The same bytes
    as `hocuspocus/src/seed.ts` and the frontend make
    (`test_everybody_begins_a_document_with_the_same_characters`)."""
    doc = open_document(client=int(name.hex[-8:], 16))
    if text:
        doc[CONTENT] += re.sub(r"\r\n?", "\n", text)
    return doc.get_update()


def text_of(doc: Doc[Any]) -> str:
    return str(doc[CONTENT])


def encode(data: bytes) -> str:
    return b64encode(data).decode()


def make_edits(doc: Doc[Any], edits: Sequence[PlacedEdit]) -> None:
    """As Yjs does, which counts in UTF-16. pycrdt counts in bytes of UTF-8."""
    units = text_of(doc).encode("utf-16-le")

    def in_bytes(at: int) -> int:
        return len(units[: at * 2].decode("utf-16-le").encode())

    places = [(in_bytes(edit.at), in_bytes(edit.at + edit.remove), edit.insert) for edit in edits]
    for (_, end, _), (start, _, _) in zip(places, places[1:]):
        assert end <= start, "edits are in order, and don't overlap"
    with doc.transaction():
        for start, end, insert in reversed(places):
            if end > start:
                del doc[CONTENT][start:end]
            if insert:
                doc[CONTENT].insert(start, insert)


@dataclass
class _Room:
    doc: Doc[Any]
    revision: int
    absorbed: int | None = None
    user: UUID | None = None
    """Who typed last."""
    made: list[UUID] = field(default_factory=list)
    """Each write from outside that is in it."""


@dataclass
class StandInHost:
    rooms: dict[str, _Room] = field(default_factory=dict)
    is_away: bool = False
    pulls: list[str] = field(default_factory=list)
    """Every room it was told to come for something in."""
    closed: list[tuple[str, UUID | None]] = field(default_factory=list)
    acts: bool = True
    """It does what a pull asks. Otherwise that waits for a test to say so
    (`settle`, `sweep`)."""

    def restart(self) -> None:
        """What it hadn't stored is gone."""
        self.rooms.clear()

    def reset(self) -> None:
        self.__init__()

    # -- what the backend asks (`IHost`) --

    async def read(self, room: str, document: StoredDocument) -> LiveDocument:
        self._answer()
        live = self.rooms.get(room) or self._open(room, document)
        self._take_in(live, document.updates)
        return LiveDocument(text=text_of(live.doc), state=encode(live.doc.get_update()))

    async def edit(self, room: str, id: UUID, state: str, edits: Sequence[PlacedEdit], user: UUID) -> EditedDocument:
        self._answer()
        live = self.rooms.get(room)
        if live is None:
            raise HostAway("it was started again since")
        if id not in live.made:
            copy = open_document(b64decode(state))
            make_edits(copy, edits)
            live.doc.apply_update(copy.get_update(live.doc.get_state()))
            live.user = user
            live.made.append(id)
        self._make_storable(live)
        return EditedDocument(
            state=encode(live.doc.get_update()), text=text_of(live.doc), revision=self._next(live), absorbed=live.absorbed
        )

    async def pull(self, room: str) -> None:
        self._answer()
        self.pulls.append(room)
        if self.acts:
            await self.settle(room)

    async def close(self, room: str, user: UUID | None) -> None:
        self._answer()
        self.closed.append((room, user))
        if user is None:
            _ = self.rooms.pop(room, None)

    def _answer(self) -> None:
        if self.is_away:
            raise HostAway("a test has it away")

    # -- what it asks the backend --

    async def ask(self, method: str, path: str, *, secret: str | None = None, **carrying: Any) -> httpx.Response:
        from main import app

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://backend") as client:  # pyright: ignore[reportArgumentType]
            said = f"Bearer {read_secret() if secret is None else secret}"
            return await client.request(method, f"/internal/documents/{path}", headers={"Authorization": said}, **carrying)

    async def load(self, room: str) -> _Room | None:
        """None for a room that is over, or of no file of text."""
        if room not in self.rooms:
            entry, name = read_room(room)
            answer = await self.ask("GET", f"{entry}/{name}")
            if answer.status_code in (404, 409):
                return None
            assert answer.status_code == 200, answer.text
            _ = self._open(room, StoredDocument.model_validate_json(answer.content))
        return self.rooms[room]

    async def store(self, room: str, *, quiet: bool = True) -> int:
        """Answers with the status."""
        live = self.rooms[room]
        path, body = self.say(room, quiet=quiet)
        answer = await self.ask("PUT", path, json=body)
        if answer.status_code in (404, 409):
            _ = self.rooms.pop(room, None)
        elif answer.status_code == 200:
            updates = [HandedIn.model_validate(one) for one in answer.json()["updates"]]
            if updates:
                self._take_in(live, updates)
                return await self.store(room, quiet=quiet)
        return answer.status_code

    def say(self, room: str, *, quiet: bool) -> tuple[str, dict[str, Any]]:
        """What it stores of the document as it is now, and where."""
        live, (entry, name) = self.rooms[room], read_room(room)
        self._make_storable(live)
        return f"{entry}/{name}", {
            "state": encode(live.doc.get_update()),
            "text": text_of(live.doc),
            "revision": self._next(live),
            "quiet": quiet,
            "absorbed": live.absorbed,
        }

    async def settle(self, room: str) -> None:
        """Come for what waits, and store what the document says once nobody types."""
        live = await self.load(room)
        if live is not None:
            _ = await self.store(room)

    async def sweep(self) -> None:
        for one in (await self.ask("GET", "waiting")).json():
            await self.settle(f"{one['entry']}-{one['name']}")

    # -- what browsers do --

    async def join(self, room: str) -> Doc[Any] | None:
        """The document everybody in the room has; None if they aren't let in."""
        if self.is_away:
            return None
        live = await self.load(room)
        return None if live is None else live.doc

    def hear(self, room: str, update: bytes, user: UUID) -> None:
        """Somebody typed."""
        live = self.rooms[room]
        if live.doc.get_update(live.doc.get_state()) != update:
            live.doc.apply_update(update)
            live.user = user

    def _open(self, room: str, document: StoredDocument) -> _Room:
        assert (document.state is None) == (document.seed is not None)
        _, name = read_room(room)
        began = build_seed(name, document.seed or "") if document.state is None else b64decode(document.state)
        self.rooms[room] = live = _Room(open_document(began), document.revision)
        self._take_in(live, document.updates)
        return live

    @staticmethod
    def _take_in(live: _Room, updates: Sequence[HandedIn]) -> None:
        for one in updates:
            if live.absorbed is None or one.id > live.absorbed:
                live.doc.apply_update(b64decode(one.update))
                live.absorbed, live.user = one.id, one.user

    @staticmethod
    def _next(live: _Room) -> int:
        live.revision = max(live.revision + 1, time.time_ns() // 1000)
        return live.revision

    @staticmethod
    def _make_storable(live: _Room) -> None:
        text = text_of(live.doc)
        units = [
            PlacedEdit(
                at=len(text[: one.start()].encode("utf-16-le")) // 2,
                remove=len(one[0]),
                insert="\ufffd" if one[0] == "\x00" else "\n",
            )
            for one in UNSTORABLE.finditer(text)
        ]
        make_edits(live.doc, units)


STAND_IN = StandInHost()
"""The one that every test has."""
