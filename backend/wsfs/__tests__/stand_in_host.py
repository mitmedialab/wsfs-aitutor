"""The documents' host, for tests: what `hocuspocus/` does, in a few lines.

ONE THING THAT THE BACKEND CAN TELL IS LEFT OUT. The host stores a document
that lacks what an update in it rests on as not quiet, so that no version is
made of it (`isWhole` in `hocuspocus/src/documents.ts`). pycrdt does not say
whether a document is whole, so this one stores such a document as quiet. The
host's own tests have that case (`hocuspocus/test/`).

It asks the backend as the host does, over the same routes with the same secret
(`routes/internal_documents.py`), and is asked what the host is asked
(`wsfs/host.IHost`). A test can have it away, slow, or started again. Browsers'
sockets are method calls: `join` and `hear`.

`conftest.py` gives every test this one instead of the real one, which has tests
of its own (`hocuspocus/test/`).
"""

from __future__ import annotations

import asyncio

import re
import time
from base64 import b64decode, b64encode
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from secrets import randbits
from typing import Any
from uuid import UUID, uuid4

import httpx
from pycrdt import Doc
from pycrdt import Text as SharedText

from wsfs.host import HandedIn, HostAway, PlacedEdit, StoredDocument, read_room, read_secret
from wsfs.models import Waiting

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
    loader = uuid4()
    _ = await main.load_document(backend, entry, name, loader)
    _ = await main.store_document(
        backend,
        entry,
        name,
        loader=loader,
        state=b"nobody here reads it",
        text=text,
        revision=1 if held is None else held.revision + 1,
        quiet=True,
        absorbed=(),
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
    absorbed: set[UUID] = field(default_factory=set[UUID])
    """What browsers brought that the document has, and that still waited when
    it last heard: each by its key."""
    wrote: set[UUID] = field(default_factory=set[UUID])
    """The writes it has made of the document and stored."""


@dataclass
class StandInHost:
    rooms: dict[str, _Room] = field(default_factory=dict[str, _Room])
    is_away: bool = False
    pulls: list[str] = field(default_factory=list[str])
    """Every room it was told to come for something in."""
    closed: list[tuple[str, UUID | None]] = field(default_factory=list[tuple[str, UUID | None]])
    acts: bool = True
    """It does what a pull asks. Otherwise that waits for a test to say so
    (`settle`, `sweep`)."""
    dies_before_showing: bool = False
    """It is killed once, after it stored a write and before anybody in the room
    got it: what it had in memory is gone."""
    dies_with_a_write_on_its_way: bool = False
    """It is killed once, as it sends the store that has a write in it. That
    store is `on_its_way`, for a test to have it arrive when it likes."""
    on_its_way: tuple[str, dict[str, Any]] | None = None
    meanwhile: Callable[[], None] | None = None
    """What happens, once, while the backend works out what a write changes."""
    merges: bool = True
    """Whether it can ask what a write changes. Otherwise the write waits."""
    took: dict[UUID, list[bytes]] = field(default_factory=dict[UUID, list[bytes]])
    """What it had of each document whenever it was killed."""
    is_typed_in: bool = False
    """Somebody is typing: what it stores when it is told to come isn't quiet."""
    _one_at_a_time: dict[str, asyncio.Lock] = field(default_factory=dict[str, asyncio.Lock])
    loader: UUID = field(default_factory=uuid4)
    """Which host it is, since it was last started: what it shows as it loads a
    document and as it stores one. The backend takes a store only from the last
    that loaded."""
    fails_to_ask: bool = False
    """The next time it is told to come, it can't reach the backend, once. It
    asks before anything else, for a document it has open too."""

    def restart(self) -> None:
        """What it hadn't stored is gone."""
        for room, live in self.rooms.items():
            self.took.setdefault(read_room(room)[1], []).append(live.doc.get_update())
        self.rooms.clear()
        self.loader = uuid4()

    def reset(self) -> None:
        self.__init__()

    # -- what the backend tells it (`IHost`) --

    async def pull(self, room: str) -> None:
        self._answer()
        self.pulls.append(room)
        if self.acts:
            if self.fails_to_ask:
                self.fails_to_ask = False
                raise HostAway("it could not ask for the document")
            await self.settle(room, quiet=not self.is_typed_in)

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
        """`path` is under `/internal/documents/`, or from the root with a "/".
        It says which host it is with what it stores, unless the caller does."""
        from main import app

        if not path.startswith("/") and path != "waiting" and "json" in carrying:
            carrying["json"] = {"loader": str(self.loader)} | carrying["json"]

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://backend") as client:  # pyright: ignore[reportArgumentType]
            said = f"Bearer {read_secret() if secret is None else secret}"
            where = path if path.startswith("/") else f"/internal/documents/{path}"
            return await client.request(method, where, headers={"Authorization": said}, **carrying)

    async def load(self, room: str) -> _Room | None:
        """None for a room that is over, or of no file of text, or when it was
        killed on the way (`dies_before_showing`)."""
        if room not in self.rooms:
            entry, name = read_room(room)
            # It says which host it is as it loads, and has the document from then on.
            answer = await self.ask("GET", f"{entry}/{name}", params={"loader": str(self.loader)})
            if answer.status_code in (404, 409):
                return None
            assert answer.status_code == 200, answer.text
            document = StoredDocument.model_validate_json(answer.content)
            _ = self._open(room, document)
            _ = await self._take_in(room, document.updates)
        return self.rooms.get(room)

    async def come(self, room: str, *, claims: bool = False) -> _Room | None:
        """Ask for what waits, of a document it has open too: it was told to,
        and what it remembers says nothing of what came since.

        WITHOUT SAYING WHICH HOST IT IS, unless it `claims` the document again
        after a store was turned away. A host has this and a store on their
        way at once. Were this a claim, one that died could have it arrive
        after the next host loaded, and its late store would be taken.

        ONE THAT CLAIMS TAKES IN WHAT IS STORED FIRST: the other host stored
        it, and may have let go of what browsers handed in on the strength of
        that. Then the two hosts lose nothing of each other's."""
        if room not in self.rooms:
            return await self.load(room)
        entry, name = read_room(room)
        answer = await self.ask("GET", f"{entry}/{name}", params={"loader": str(self.loader)} if claims else {})
        if answer.status_code in (404, 409):
            _ = self.rooms.pop(room, None)
            return None
        assert answer.status_code == 200, answer.text
        document = StoredDocument.model_validate_json(answer.content)
        if claims and document.state is not None:
            self.rooms[room].doc.apply_update(b64decode(document.state))
        _ = await self._take_in(room, document.updates)
        return self.rooms.get(room)

    async def store(self, room: str, *, quiet: bool = True, again: bool = True) -> int:
        """Answers with the status, which is that it was stored or that the
        document is over. Anything else is a fault of the backend's."""
        path, body = self.say(room, quiet=quiet)
        answer = await self.ask("PUT", path, json=body)
        if answer.status_code in (404, 409):
            _ = self.rooms.pop(room, None)
            return answer.status_code
        if answer.status_code == 412 and again:
            # Another host loaded it meanwhile. One that is alive says that it has it, and stores again.
            _ = await self.come(room, claims=True)
            return await self.store(room, quiet=quiet, again=False) if room in self.rooms else 412
        assert answer.status_code == 200, f"the host's store was answered {answer.status_code}: {answer.text}"
        updates = [HandedIn.model_validate(one) for one in answer.json()["updates"]]
        if room in self.rooms:
            # What it named and is listed no more was let go with this state.
            self.rooms[room].absorbed &= {one.key for one in updates}
        if await self._take_in(room, updates) and room in self.rooms:
            return await self.store(room, quiet=quiet)
        return answer.status_code

    def say(self, room: str, *, quiet: bool) -> tuple[str, dict[str, Any]]:
        """What it stores of the document as it is now, and where."""
        live, (entry, name) = self.rooms[room], read_room(room)
        self._make_storable(live.doc)
        return f"{entry}/{name}", {
            "loader": str(self.loader),  # of the host that says it, whenever it arrives
            "state": encode(live.doc.get_update()),
            "text": text_of(live.doc),
            "revision": self._next(live),
            "quiet": quiet,
            "absorbed": [str(key) for key in sorted(live.absorbed)],
            "wrote": None,
        }

    async def settle(self, room: str, *, quiet: bool = True) -> None:
        """Come for what waits, and store what the document says: once nobody
        types, unless it is told that somebody does."""
        async with self._one_at_a_time.setdefault(room, asyncio.Lock()):
            # As the host does: told twice at once, the second would find a
            # write still waiting that the first is making of the document.
            live = await self.come(room)
            if live is not None:
                _ = await self.store(room, quiet=quiet)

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

    def _open(self, room: str, document: StoredDocument) -> _Room:
        assert (document.state is None) == (document.seed is not None)
        _, name = read_room(room)
        began = build_seed(name, document.seed or "") if document.state is None else b64decode(document.state)
        self.rooms[room] = live = _Room(open_document(began), document.revision)
        return live

    async def _take_in(self, room: str, waiting: Sequence[HandedIn]) -> bool:
        """What browsers brought is in the document at once. Then each write, in
        order (`_write`). Answers whether the document was given anything."""
        live, given = self.rooms[room], False
        for one in waiting:
            if one.kind is Waiting.UPDATE and one.key not in live.absorbed:
                assert one.update is not None
                live.doc.apply_update(b64decode(one.update))
                live.absorbed.add(one.key)
                given = True
        for one in waiting:
            if one.kind is Waiting.WRITE and one.key not in live.wrote and self.rooms.get(room) is live:
                given = await self._write(room, live, one) or given
        return given

    async def _write(self, room: str, live: _Room, write: HandedIn) -> bool:
        """Make of the document what a writer made of the file, exactly once
        whatever happens to this host on the way.

        The edits are made in a copy, which is stored with the write's name
        (`wrote`). Only when that is answered are they in the document that
        people see. Killed before the answer, nobody has them, and whoever
        loads next finds either the row or a state that has the write."""
        if not self.merges:
            return False
        entry, name = read_room(room)
        self._make_storable(live.doc)
        text, copy = text_of(live.doc), open_document(live.doc.get_update())  # a client id of its own
        answer = await self.ask(
            "POST",
            "/internal/merge",
            json={"entry": str(entry), "text": text, "base": str(write.base), "after": str(write.after)},
        )
        if self.meanwhile is not None:
            meanwhile, self.meanwhile = self.meanwhile, None
            meanwhile()
        if answer.status_code == 200:
            make_edits(copy, [PlacedEdit.model_validate(one) for one in answer.json()["edits"]])
        elif answer.status_code != 410:  # 410: it can't be read, and is let go as it is
            return False
        # All the document says by now goes with it, so that what is stored
        # lacks nothing `absorbed` says it has.
        copy.apply_update(live.doc.get_update(copy.get_state()))
        self._make_storable(copy)
        says = {
            "loader": str(self.loader),
            "state": encode(copy.get_update()),
            "text": text_of(copy),
            "revision": self._next(live),
            "quiet": False,
            "absorbed": [str(key) for key in sorted(live.absorbed)],
            "wrote": str(write.key),
        }
        if self.dies_with_a_write_on_its_way:
            self.dies_with_a_write_on_its_way, self.on_its_way = False, (f"{entry}/{name}", says)
            self.restart()
            return False
        stored = await self.ask("PUT", f"{entry}/{name}", json=says)
        if stored.status_code in (404, 409):
            _ = self.rooms.pop(room, None)
            return False
        assert stored.status_code == 200, f"the host's store was answered {stored.status_code}: {stored.text}"
        if any(one["key"] == str(write.key) for one in stored.json()["updates"]):
            return False
        if self.dies_before_showing:
            self.dies_before_showing = False
            self.restart()
            return False
        live.doc.apply_update(copy.get_update(live.doc.get_state()))
        live.wrote.add(write.key)
        return True

    @staticmethod
    def _next(live: _Room) -> int:
        live.revision = max(live.revision + 1, time.time_ns() // 1000)
        return live.revision

    @staticmethod
    def _make_storable(doc: Doc[Any]) -> None:
        text = text_of(doc)
        units = [
            PlacedEdit(
                at=len(text[: one.start()].encode("utf-16-le")) // 2,
                remove=len(one[0]),
                insert="\ufffd" if one[0] == "\x00" else "\n",
            )
            for one in UNSTORABLE.finditer(text)
        ]
        make_edits(doc, units)


STAND_IN = StandInHost()
"""The one that every test has."""
