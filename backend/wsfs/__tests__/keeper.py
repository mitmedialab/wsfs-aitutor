"""What the keeper carries into a room, and what it must not.

No database and no network: the room is a pycrdt document held here, the
file is whatever the test says it is. The claim that matters is about ORDER --
a settle that lands between a room's own write and the note about it must
find nothing to carry.

EVERY TEST RUNS FOUR TIMES, once per service: the stand-in below, the
in-process `InMemory`, and `YSweet` and `Liveblocks` talking to stubs of their
document APIs (`_StubbedYSweet`, `_StubbedLiveblocks`). Whatever the service, a member typing is a change to the
document the service holds.
"""

from __future__ import annotations

import asyncio
import json
import random
import time
from difflib import SequenceMatcher
from types import SimpleNamespace
from typing import Any, cast

import httpx
import pytest
from pycrdt import Doc, Text

from wsfs import keeper as keeper_module
from wsfs.collaboration import InMemory, Liveblocks, YSweet
from wsfs.keeper import Keeper
from wsfs.main import RoomWrite, _commit
from wsfs.room_loss import Kept, clients_of
from wsfs.rooms import CONTENT, Change, StoredFile, build_carry_update

ENTRY = "entry"


class _Room:
    """An in-process stand-in for the collaboration service."""

    def __init__(self) -> None:
        self.doc: Doc[Any] = Doc()
        self.doc[CONTENT] = Text()
        self.send_count = 0
        self.create_count = 0

    async def create(self, room: str) -> None:
        self.create_count += 1

    async def document(self, room: str) -> bytes:
        return self.doc.get_update()

    async def send(self, room: str, update: bytes) -> None:
        self.send_count += 1
        self.doc.apply_update(update)

    def type(self, text: str) -> None:
        """What a member's editor does: append through the document."""
        self.doc[CONTENT] += text

    def text(self) -> str:
        return str(self.doc[CONTENT])


class _File:
    def __init__(self) -> None:
        self.versions: dict[str, str] = {}
        self.head: str | None = None

    def store(self, version: str, text: str) -> None:
        self.versions[version] = text
        self.head = version

    async def now(self, entry: str) -> StoredFile | None:
        if self.head is None:
            return None
        return StoredFile(text=self.versions[self.head], version=self.head)

    async def at(self, entry: str, version: str) -> str | None:
        return self.versions.get(version)

    async def older(self, entry: str, version: str, most: int) -> list[StoredFile]:
        names = list(self.versions)
        return [StoredFile(text=self.versions[name], version=name) for name in names[: names.index(version)][::-1][:most]]


class _Copies:
    """The one copy a `Standings` here keeps, whichever room it is of."""

    copy: Kept | None = None

    async def kept(self, entry: str) -> Kept | None:
        return self.copy

    async def keep(self, entry: str, copy: Kept) -> None:
        self.copy = copy


class _Standings(_Copies):
    def __init__(self) -> None:
        self.base: str | None = None
        self.created = False

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        return (self.created, self.base)

    async def remember(self, entry: str, base: str | None) -> None:
        self.created = True
        self.base = base


def _doc() -> Doc[Any]:
    """A document whose client id is as long as a browser makes one. pycrdt's
    own are longer, and Y-Sweet changes those (`_with_short_ids`)."""
    return Doc(client_id=random.getrandbits(32))


def _rooted(doc: Doc[Any]) -> Doc[Any]:
    """The document with its text declared, so a member can type into it."""
    doc[CONTENT] = Text()
    return doc


class _Served:
    """`_Room`'s shape over a real implementation: the keeper talks to the
    service, and the test types into the document the service holds."""

    def __init__(self, service: Any, rooms: dict[str, Doc[Any]]) -> None:
        self.service = service
        self._rooms = rooms
        self.send_count = 0
        self.create_count = 0

    @property
    def doc(self) -> Doc[Any]:
        if ENTRY not in self._rooms:
            self._rooms[ENTRY] = _doc()
        return _rooted(self._rooms[ENTRY])

    async def create(self, room: str) -> None:
        self.create_count += 1
        await self.service.create(room)

    async def document(self, room: str) -> bytes:
        return await self.service.document(room)

    async def send(self, room: str, update: bytes) -> None:
        self.send_count += 1
        await self.service.send(room, update)

    def type(self, text: str) -> None:
        self.doc[CONTENT] += text

    def text(self) -> str:
        return str(self.doc[CONTENT])


class _StubbedYSweet:
    """Y-Sweet's document API (0.9.1), answered from pycrdt documents here."""

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}
        self.damaged: set[str] = set()
        """Rooms whose stored file it can't read. Every request for one but its
        token is a 500 with nothing in it (measured against 0.9.1: a file cut
        short, emptied, or of random bytes)."""
        self.is_without_its_store = False
        """Then every room is, though it still answers that it is ready."""
        self.is_down = False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if self.is_down:
            raise httpx.ConnectError("All connection attempts failed", request=request)
        asked_for = json.loads(request.content)["docId"] if path == "/doc/new" else path.split("/")[2]
        if path.endswith("/auth"):
            return httpx.Response(200, json={"docId": asked_for, "url": f"ws://127.0.0.1:8080/d/{asked_for}/ws"})
        if self.is_without_its_store or asked_for in self.damaged:
            return httpx.Response(500)
        if request.method == "POST" and path == "/doc/new":
            self.rooms.setdefault(json.loads(request.content)["docId"], _doc())
            return httpx.Response(200, json={})
        room = path.split("/")[2]
        doc = self.rooms.setdefault(room, _doc())
        if request.method == "GET" and path.endswith("/as-update"):
            return httpx.Response(200, content=doc.get_update())
        if request.method == "POST" and path.endswith("/update"):
            doc.apply_update(_with_short_ids(doc.get_update(), request.content))
            return httpx.Response(200)
        return httpx.Response(404)


def _with_short_ids(live: bytes, update: bytes) -> bytes:
    """`update` to the room `live`, as Y-Sweet takes it in: a client id is read
    into 32 bits, those past them or'ed over the first. pycrdt's are 53 bits
    long, so what this backend writes is under another id once it is there
    (measured against 0.9.1: 45 ids of 45). A browser's are 32 bits, and stay."""

    def opened(update: bytes, client_id: int | None = None) -> Doc[Any]:
        doc: Doc[Any] = Doc(client_id=client_id)
        doc[CONTENT] = Text()
        doc.apply_update(update)
        return doc

    sent = opened(live)
    sent.apply_update(update)
    long_ids = [one for one in clients_of(sent.get_update()) if one >= 2**32]
    if not long_ids:
        return update
    [rest], shift, short_id = long_ids, 0, 0
    while rest:
        short_id |= (rest & 0x7F) << (shift % 32) & 0xFFFFFFFF
        rest, shift = rest >> 7, shift + 7
    doc = opened(live, short_id)
    was, before, after = doc.get_state(), str(doc[CONTENT]), str(sent[CONTENT])
    changes = SequenceMatcher(None, before, after, autojunk=False).get_opcodes()
    for op, start, end, after_start, after_end in reversed(changes):
        if op != "equal":
            at = len(before[:start].encode())
            del doc[CONTENT][at : at + len(before[start:end].encode())]
            doc[CONTENT].insert(at, after[after_start:after_end])
    return doc.get_update(was)


class _StubbedLiveblocks:
    """Liveblocks' REST API as it is documented, answered from pycrdt documents
    here. Unlike Y-Sweet it makes no room by being asked about one: reading or
    writing one it does not have is a 404."""

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST" and path == "/v2/rooms":
            room = json.loads(request.content)["id"]
            self.rooms.setdefault(room, Doc())
            return httpx.Response(200, json={"type": "room", "id": room})
        doc = self.rooms.get(path.split("/")[3])
        if doc is None:
            return httpx.Response(404, json={"error": "ROOM_NOT_FOUND", "message": "Room not found"})
        if request.method == "GET" and path.endswith("/ydoc-binary"):
            return httpx.Response(200, content=doc.get_update())
        if request.method == "PUT" and path.endswith("/ydoc"):
            doc.apply_update(request.content)
            return httpx.Response(200)
        return httpx.Response(404)


SERVICES = ("stand-in", "in-memory", "y-sweet, stubbed", "liveblocks, stubbed")
_service = SERVICES[0]


@pytest.fixture(autouse=True, params=SERVICES)
def _each_service(request: pytest.FixtureRequest):
    global _service
    _service = request.param
    yield
    _service = SERVICES[0]


def _room() -> Any:
    if _service == "in-memory":
        memory = InMemory()
        return _Served(memory, memory.rooms)
    if _service == "y-sweet, stubbed":
        stub = _StubbedYSweet()
        return _Served(
            YSweet("ys://127.0.0.1:8080", transport=httpx.MockTransport(stub)), stub.rooms
        )
    if _service == "liveblocks, stubbed":
        stub = _StubbedLiveblocks()
        return _Served(Liveblocks("sk_test", transport=httpx.MockTransport(stub)), stub.rooms)
    return _Room()


def _keeper() -> tuple[Keeper, _Room, _File]:
    room, file = _room(), _File()
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    return keeper, room, file


async def _opened(keeper: Keeper, room: _Room, file: _File) -> None:
    """A file with a room seeded from it, the way opening it leaves things."""
    file.store("v1", "print(1)\n")
    assert await keeper.ensure(ENTRY) == "v1"
    assert room.text() == "print(1)\n"


async def test_a_room_left_from_before_says_the_file_once() -> None:
    """The service still holds a room this host has forgotten -- the database
    switched to another service and back, with its rooms reset. Opening the
    file brings that room to the file's text, rather than putting the file's
    text in after what it held."""
    keeper, room, file = _keeper()
    room.type("# left from before\nprint(0)\n")
    file.store("v1", "print(1)\n")

    assert await keeper.ensure(ENTRY) == "v1"
    assert room.text() == "print(1)\n"


async def test_a_room_left_from_before_that_already_says_the_file_is_sent_nothing() -> None:
    keeper, room, file = _keeper()
    room.type("print(1)\n")
    file.store("v1", "print(1)\n")

    before = room.send_count
    assert await keeper.ensure(ENTRY) == "v1"
    assert room.send_count == before
    assert room.text() == "print(1)\n"


async def test_a_room_that_wrote_is_settled_where_it_stands() -> None:
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    room.type("print(2)\n")
    file.store("v2", room.text())  # the room's own store lands ...
    await keeper.note_stored(ENTRY, "v2")  # ... and the host is told with it
    room.type("print(3)\n")  # typing goes on before anybody settles

    before = room.send_count
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.send_count == before
    assert room.text() == "print(1)\nprint(2)\nprint(3)\n"


async def test_a_late_note_about_an_older_write_carries_nothing() -> None:
    """Two members store one after the other; the FIRST one's note arrives last.

    Each member tells the host about its write once the answer comes back,
    and answers come back in any order. A note that set the standing to
    whatever it named put the room back at v2 with the file at v3 -- and the
    next settle carried v3's change, the room's own typing, back into a room
    that already held it, placed by matching text. In a group of students
    building a molecule that left `"b    },\n    {\n ... y": ""` in the file.
    """
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    room.type('{"id": "a1", "by": ""},\n')
    file.store("v2", room.text())
    await keeper.note_stored(ENTRY, "v2")  # with the write
    room.type('{"id": "a2", "by": ""},\n')
    file.store("v3", room.text())
    await keeper.note_stored(ENTRY, "v3")  # with the write
    room.type('{"id": "a3", "by": ""},\n')  # typing goes on
    await keeper.note_stored(ENTRY, "v2")  # the first member's own note, late

    before = room.send_count
    assert await keeper.ensure(ENTRY) == "v3"
    assert room.send_count == before
    assert room.text() == 'print(1)\n{"id": "a1", "by": ""},\n{"id": "a2", "by": ""},\n{"id": "a3", "by": ""},\n'


async def test_a_stranger_s_write_after_the_room_s_own_is_still_carried() -> None:
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    room.type("print(2)\n")
    file.store("v2", room.text())
    await keeper.note_stored(ENTRY, "v2")
    file.store("v3", "print(1)\nprint(2)\nprint(9)\n")  # nobody in the room wrote this

    assert await keeper.ensure(ENTRY) == "v3"
    assert room.text() == "print(1)\nprint(2)\nprint(9)\n"


async def test_without_the_note_a_room_ahead_of_its_own_store_gains_nothing() -> None:
    """The store raced its note: the room already holds every character."""
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    room.type("print(2)\n")
    file.store("v2", room.text())
    room.type("print(3)\n")

    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "print(1)\nprint(2)\nprint(3)\n"


async def test_a_page_saved_as_it_closed_only_adds_what_the_room_missed() -> None:
    """The emergency save carries the last keystrokes the room never got."""
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    room.type("print(2)\nprint(3")  # what reached the room before the tab went
    file.store("v2", "print(1)\nprint(2)\nprint(3)\n")  # what the page saved on its way out

    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "print(1)\nprint(2)\nprint(3)\n"


async def test_an_insertion_in_the_middle_is_carried_once() -> None:
    keeper, room, file = _keeper()
    file.store("v1", "a\nc\n")
    await keeper.ensure(ENTRY)

    room.type("")  # the room stands at v1
    file.store("v2", "a\nb\nc\n")
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "a\nb\nc\n"

    # and again, when the room already typed the same line itself
    keeper, room, file = _keeper()
    file.store("v1", "a\nc\n")
    await keeper.ensure(ENTRY)
    room.doc[CONTENT].insert(2, "b\n")
    file.store("v2", "a\nb\nc\n")
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "a\nb\nc\n"


async def test_an_item_put_before_one_that_begins_the_same_is_carried_whole() -> None:
    """A restore putting a list item back in front of a neighbor that starts
    with the same characters: the shared start is not the room's copy of it."""
    keeper, room, file = _keeper()
    first = '[\n  {\n    "id": "a2gdfe"\n  }\n]'
    file.store("v1", first)
    await keeper.ensure(ENTRY)

    room.type("")  # the room stands at v1
    restored_text = '[\n  {\n    "id": "amp7og"\n  },\n  {\n    "id": "a2gdfe"\n  }\n]'
    file.store("v2", restored_text)
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == restored_text


async def test_a_stranger_s_write_is_still_carried_in() -> None:
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    file.store("v2", "print(1)\nprint(0)\n")  # a kernel, an upload, a tool
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "print(1)\nprint(0)\n"


async def test_a_base_nobody_can_read_carries_nothing() -> None:
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    await keeper.note_stored(ENTRY, "never-issued")
    file.store("v2", "print(1)\nprint(2)\n")
    before = room.send_count
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.send_count == before


async def test_a_file_that_is_not_text_has_no_room() -> None:
    """Bytes written over it, or a deletion: `ensure` answers None, and asks
    the service for nothing."""
    keeper, room, file = _keeper()
    assert await keeper.ensure(ENTRY) is None
    assert (room.create_count, room.send_count) == (0, 0)


async def test_a_room_is_created_once_ever_even_after_a_restart() -> None:
    """Nothing destroys a room, so the standings remember that it was made,
    and the next process does not ask the service again."""
    room, file, standings = _room(), _File(), _Standings()
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    await _opened(keeper, room, file)
    assert room.create_count == 1

    restarted_keeper = Keeper(collaboration=room, files=file, standings=standings)
    file.store("v2", "print(1)\nprint(0)\n")  # a stranger's write
    assert await restarted_keeper.ensure(ENTRY) == "v2"
    assert room.text() == "print(1)\nprint(0)\n"
    assert room.create_count == 1


class _SlowStandings(_Standings):
    """Standings whose `remember` waits while `slow` is clear."""

    def __init__(self) -> None:
        super().__init__()
        self.slow = asyncio.Event()
        self.slow.set()

    async def remember(self, entry: str, base: str | None) -> None:
        await self.slow.wait()
        await super().remember(entry, base)


async def test_a_settle_during_a_slow_note_finds_the_new_standing() -> None:
    """`note_stored` moves the keeper's own memory before it writes the standings
    down. A settle arriving while that write is under way finds the room
    where the note put it, and carries nothing."""
    room, file, standings = _room(), _File(), _SlowStandings()
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    await _opened(keeper, room, file)

    room.type("print(2)\n")
    file.store("v2", room.text())
    standings.slow.clear()
    note = asyncio.create_task(keeper.note_stored(ENTRY, "v2"))
    await asyncio.sleep(0)  # the note is now writing the standings down
    room.type("print(3)\n")

    before = room.send_count
    assert await asyncio.wait_for(keeper.ensure(ENTRY), 1) == "v2"
    assert room.send_count == before
    assert room.text() == "print(1)\nprint(2)\nprint(3)\n"
    standings.slow.set()
    await note


async def test_a_write_landing_as_the_standing_is_first_read_is_not_put_behind() -> None:
    """After a restart the first settle asks the table where the room stands. A
    member's write that commits before that answer is used is the later of the
    two: put behind it, the room keeps what the next program's write takes out."""
    room, file, standings = _room(), _File(), _Standings()
    await _opened(Keeper(collaboration=room, files=file, standings=standings), room, file)
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    was_read, answers = asyncio.Event(), asyncio.Event()
    read = standings.standing

    async def slowly(entry: str) -> tuple[bool, str | None]:
        answer = await read(entry)
        was_read.set()
        await answers.wait()
        return answer

    standings.standing = slowly  # type: ignore[method-assign]
    settling = asyncio.create_task(keeper.ensure(ENTRY))
    await was_read.wait()
    room.type("print(2)\n")
    _ = keeper.expect_own(ENTRY, "v2")  # as `_commit` lands a member's write
    file.store("v2", room.text())
    await standings.remember(ENTRY, "v2")
    keeper.stand_at(ENTRY, "v2")
    answers.set()
    await settling

    file.store("v3", "print(1)\ntotal = 5\n")  # a program rewrites that line
    assert await keeper.ensure(ENTRY) == "v3"
    assert room.text() == "print(1)\ntotal = 5\n"


class _Meanwhile(_File):
    """A file whose `at` does `then` first, once: something happening while
    the keeper builds a carry. `after_now` is the same for each `now` in turn:
    a settle reads the file, then again once it has its turn, and a carry reads
    it a third time."""

    def __init__(self, then: Any) -> None:
        super().__init__()
        self.then = then
        self.after_now: list[Any] = []

    async def now(self, entry: str) -> StoredFile | None:
        answer = await super().now(entry)
        if self.after_now and (then := self.after_now.pop(0)) is not None:
            then()
        return answer

    async def at(self, entry: str, version: str) -> str | None:
        then, self.then = self.then, None
        if then is not None:
            then()
        return await super().at(entry, version)


async def test_a_room_that_catches_up_while_a_carry_is_built_is_sent_nothing() -> None:
    """The room is read once to decide and again to build the update. If it
    caught up in between, there is nothing left to send."""
    room = _room()
    file = _Meanwhile(lambda: room.type("print(9)\n"))  # a member types it too
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    await _opened(keeper, room, file)

    file.store("v2", "print(1)\nprint(9)\n")  # a stranger's write
    before = room.send_count
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.send_count == before
    assert room.text() == "print(1)\nprint(9)\n"


async def test_a_write_landing_while_an_earlier_one_is_carried_is_carried_once() -> None:
    """`_carry` reads the file again, so it can carry a write newer than the
    one that called for it. The room stands at the one it carried: left at the
    older, the next settle carried the newer in again."""
    room = _room()
    file = _Meanwhile(None)
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    file.store("v1", "a\nz\n")
    await keeper.ensure(ENTRY)

    file.store("v2", "a\nb\nz\n")  # a program writes ...
    file.after_now = [None, lambda: file.store("v3", "a\nb\nc\nz\n")]  # ... and again, before that is carried
    assert await keeper.ensure(ENTRY) == "v3"
    assert room.text() == "a\nb\nc\nz\n"

    room.doc[CONTENT].insert(4, "typed\n")  # a member, between the two
    assert await keeper.ensure(ENTRY) == "v3"
    assert room.text() == "a\nb\ntyped\nc\nz\n"


@pytest.mark.parametrize("ask", ["ensure", "check"])
async def test_a_store_landing_as_the_file_is_read_leaves_the_room_at_it(ask: str) -> None:
    """Somebody joins, or hears of a write, while a member types: the file is
    read at the member's last write but one, and the last lands before the
    answer is used. The room was put back to the one read, and the next
    program's write carried from there."""
    room, file = _room(), _Meanwhile(lambda: None)
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    await _opened(keeper, room, file)

    def store(version: str, line: str) -> None:
        room.type(line)
        _ = keeper.expect_own(ENTRY, version)
        file.store(version, room.text())
        keeper.stand_at(ENTRY, version)

    store("v2", "print(2)\n")
    # `ensure` reads once before its turn and once in it, and this is the second.
    file.after_now = [None] * (ask == "ensure") + [lambda: store("v3", "print(3)\n")]
    if ask == "ensure":
        keeper.forget_standing(ENTRY)
    _ = await getattr(keeper, ask)(ENTRY)

    file.store("v4", "print(1)\nprint(2)\ntotal = 5\n")  # a program rewrites the last line
    assert await keeper.ensure(ENTRY) == "v4"
    assert room.text() == "print(1)\nprint(2)\ntotal = 5\n"


async def test_a_member_s_write_read_before_its_note_is_not_carried() -> None:
    """The write is there to be read before the keeper hears it landed. Its
    version was named beforehand, so a settle in between knows whose it is,
    and so does a carry that reads the file again."""
    room, file = _room(), _File()
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    file.store("v1", "a\n")
    await keeper.ensure(ENTRY)

    for version, line in (("v2", "b\n"), ("v3", "c\n")):
        if version == "v3":  # with a program's write to be carried, too
            file.store("p", room.text())
        room.doc[CONTENT].insert(len(room.text()), line)
        stored = room.text()
        _ = keeper.expect_own(ENTRY, version)
        file.store(version, stored)
        room.doc[CONTENT].insert(0, "typed since\n")
        assert await keeper.ensure(ENTRY) == version
        assert room.text() == "typed since\n" + stored


async def test_a_member_s_write_landing_as_a_program_s_is_carried_is_left_alone() -> None:
    """The member's is the newer, and the room holds it: carried from where
    the room stood, it would bring the member's own typing in again."""
    room, file = _room(), _Meanwhile(None)
    keeper = Keeper(collaboration=room, files=file, standings=_Standings())
    file.store("v1", "a\n")
    await keeper.ensure(ENTRY)
    room.doc[CONTENT].insert(0, "typed\n")
    file.store("p", "a\n")  # a program saves the file as it was

    def a_member_stores() -> None:
        _ = keeper.expect_own(ENTRY, "v2")
        file.store("v2", "typed\na\n")
        room.doc[CONTENT].insert(0, "typed since\n")

    file.after_now = [None, a_member_stores]
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "typed since\ntyped\na\n"


async def test_a_standing_the_table_would_not_take_is_written_down_the_next_time() -> None:
    """The room has a program's write, and the database fails as that is
    noted. This process went on saying that the room stood there, so nobody
    noted it again; and the room's own writes, which go by the table, were
    refused until the next restart."""
    room, file, standings = _room(), _File(), _Standings()
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    file.store("v1", "a\n")
    await keeper.ensure(ENTRY)
    file.store("v2", "a\nb\n")

    async def fail(*_: object) -> None:
        raise ConnectionError("no connection to be had")

    with pytest.MonkeyPatch.context() as broken:
        broken.setattr(standings, "remember", fail)
        with pytest.raises(ConnectionError):
            await keeper.ensure(ENTRY)
    assert await keeper.ensure(ENTRY) == "v2" == standings.base
    assert room.text() == "a\nb\n"

    # However the two came apart, opening the file puts them together.
    file.store("v3", "a\nb\nc\n")
    await keeper.ensure(ENTRY)
    standings.base = "v2"
    assert await keeper.check(ENTRY) == "v3" == standings.base
    assert room.text() == "a\nb\nc\n"


async def test_a_commit_that_failed_and_landed_all_the_same_is_asked_about_again() -> None:
    """A connection lost during a commit leaves nobody here knowing whether it
    landed. The table does; what this process remembered may be behind it."""
    room, file, standings = _room(), _File(), _Standings()
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    file.store("v1", "a\n")
    await keeper.ensure(ENTRY)
    room.doc[CONTENT].insert(0, "b\n")

    class _Lost:
        async def exec(self, _: Any) -> None: ...

        async def commit(self) -> None:
            file.store("v2", "b\na\n")
            standings.base = "v2"
            raise ConnectionError("the connection was closed in the middle of operation")

    with pytest.raises(ConnectionError):
        await _commit(
            cast(Any, SimpleNamespace(keeper=keeper)),
            cast(Any, SimpleNamespace(session=_Lost())),
            [RoomWrite(entry=cast(Any, ENTRY), version=cast(Any, "v2"), state=None)],
        )
    file.store("p", "b\na\nc\n")  # a program's, before anybody settles
    room.doc[CONTENT].insert(0, "typed since\n")
    assert await keeper.ensure(ENTRY) == "p"
    assert room.text() == "typed since\nb\na\nc\n"


async def test_a_settle_that_waited_its_turn_does_not_put_the_room_back() -> None:
    """It read the file before it waited, and members wrote meanwhile. Put
    back at what it had read, the room was sent their own typing again with
    the next program's write."""
    room, file, standings = _room(), _File(), _Standings()
    keeper = Keeper(collaboration=room, files=file, standings=standings)
    file.store("v1", "a\n")
    await keeper.ensure(ENTRY)

    file.store("v2", "a\nb\n")
    room.doc[CONTENT].insert(2, "b\n")
    async with keeper._alone_with(ENTRY):  # another settle has its turn
        waiting = asyncio.create_task(keeper.ensure(ENTRY))  # reads v2, before its note is in
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        await keeper.note_stored(ENTRY, "v2")
        room.doc[CONTENT].insert(4, "c\n")
        file.store("v3", "a\nb\nc\n")
        await keeper.note_stored(ENTRY, "v3")
    assert await waiting == "v3"
    assert standings.base == "v3"


async def test_programs_writing_and_people_typing_at_once_say_nothing_twice() -> None:
    """Everything interleaved, with every call to the service and the database
    taking a moment: each line is its own, and none is ever said twice."""
    for seed in range(12):
        text, lines = await _busy_file(seed)
        said = text.splitlines(True)
        assert not [line for line in lines if said.count(line) > 1], (seed, text)


async def _busy_file(seed: int) -> tuple[str, list[str]]:
    """One room, a person typing into it and storing, and a program writing
    the file. Returns the text it comes to rest at, and every line there was."""
    rng = random.Random(seed)
    room, file, standings, lines = _Room(), _File(), _Standings(), list[str]()
    keeper = Keeper(collaboration=room, files=file, standings=standings)

    def slowly(call: Any) -> Any:
        async def after_a_moment(*args: Any) -> Any:
            await asyncio.sleep(rng.random() * 0.002)
            answer = await call(*args)
            await asyncio.sleep(rng.random() * 0.002)
            return answer

        return after_a_moment

    for part, names in ((room, ("document", "send")), (file, ("now", "at")), (standings, ("remember",))):
        for name in names:
            setattr(part, name, slowly(getattr(part, name)))

    def new_line() -> str:
        n = len(lines)
        lines.append(f"{chr(97 + n % 26) * 3}{n:03d}{chr(65 + n * 7 % 26) * 3}\n")
        return lines[-1]

    def store(text: str) -> str:
        file.store(f"v{len(file.versions) + 1}", text)
        assert file.head is not None
        return file.head

    base = store(new_line() + new_line())
    await keeper.ensure(ENTRY)
    settling: list[asyncio.Task[Any]] = []

    async def person() -> None:
        nonlocal base
        for _ in range(20):
            before = "".join(room.text().splitlines(True)[: rng.randint(0, len(lines))])
            room.doc[CONTENT].insert(len(before), new_line())
            await asyncio.sleep(rng.random() * 0.002)
            if rng.random() < 0.5 and file.head == base:  # as `apply_within` lands a room's own write
                keeper.expect_own(ENTRY, f"v{len(file.versions) + 1}")
                standings.base = base = store(room.text())
                await asyncio.sleep(rng.random() * 0.001)
                keeper.stand_at(ENTRY, base)

    async def settle() -> None:
        nonlocal base
        base = await keeper.ensure(ENTRY) or base

    async def program() -> None:
        for _ in range(5):
            await asyncio.sleep(rng.random() * 0.02)
            assert file.head is not None
            said = file.versions[file.head].splitlines(True)
            said.insert(rng.randint(0, len(said)), new_line())
            store("".join(said))
            settling.append(asyncio.create_task(settle()))

    await asyncio.gather(person(), program())
    await asyncio.gather(*settling)
    for _ in range(2):
        await settle()
    return room.text(), lines


def _slowly(monkeypatch: pytest.MonkeyPatch, then: Any = lambda: None) -> None:
    """Every carry takes a quarter of a second to work out, as a long file's
    would, and `then` happens during the first."""
    waiting = [then]

    def build(live: bytes, change: Change) -> bytes:
        update = build_carry_update(live, change)
        loop.call_soon_threadsafe(waiting.pop() if waiting else lambda: None)
        time.sleep(0.25)
        return update

    loop = asyncio.get_running_loop()
    monkeypatch.setattr(keeper_module, "build_carry_update", build)


async def test_everybody_else_is_answered_while_a_change_is_worked_out(monkeypatch: pytest.MonkeyPatch) -> None:
    """It ran on the event loop: one person restoring an old version of a
    long file stopped the whole class until it was done."""
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)
    _slowly(monkeypatch)
    file.store("v2", "print(1)\nprint(2)\n")

    settle = asyncio.create_task(keeper.ensure(ENTRY))
    longest = 0.0
    while not settle.done():
        asked = time.perf_counter()
        await asyncio.sleep(0.001)
        longest = max(longest, time.perf_counter() - asked)
    assert await settle == "v2"
    assert room.text() == "print(1)\nprint(2)\n"
    assert longest < 0.2


async def test_typing_that_lands_while_a_change_is_worked_out_is_kept(monkeypatch: pytest.MonkeyPatch) -> None:
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)
    _slowly(monkeypatch, lambda: room.type("typed = 1\n"))
    file.store("v2", "# a stranger's\nprint(1)\n")
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "# a stranger's\nprint(1)\ntyped = 1\n"


async def test_the_same_text_typed_while_a_change_is_worked_out_is_said_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """The room caught up by itself after it was read: what was worked out
    is what it now holds."""
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)
    _slowly(monkeypatch, lambda: room.type("print(2)\n"))
    file.store("v2", "print(1)\nprint(2)\n")
    assert await keeper.ensure(ENTRY) == "v2"
    assert room.text() == "print(1)\nprint(2)\n"


async def test_a_room_that_stores_while_a_change_is_worked_out_stands_at_its_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The settle put the standing back at the version it had been carrying.
    A restart then found the room behind its own store, and carried that."""
    keeper, room, file = _keeper()
    await _opened(keeper, room, file)

    def store() -> None:
        assert keeper.expect_own(ENTRY, "v3")
        file.store("v3", "print(1)\nprint(2)\nprint(3)\n")
        keeper.stand_at(ENTRY, "v3")

    _slowly(monkeypatch, store)
    file.store("v2", "print(1)\nprint(2)\n")
    assert await keeper.ensure(ENTRY) == "v3"


async def test_a_hand_over_to_a_room_nobody_opened_creates_it_first() -> None:
    """A client that reached this host but not the service. The room may not
    exist yet, and a service refuses a write to a room nobody created."""
    keeper, room, _ = _keeper()
    member: Doc[Any] = _rooted(_doc())
    member[CONTENT] += "print(1)\n"
    update = member.get_update()

    await keeper.hand_over(ENTRY, update)
    await keeper.hand_over(ENTRY, update)  # the same update, by another route
    assert room.create_count == 1
    assert room.text() == "print(1)\n"


def test_a_write_from_a_client_that_predates_the_flag_still_validates() -> None:
    """A tab that was never refreshed sends the old body; it must not be refused."""
    from uuid import uuid4

    from pydantic import TypeAdapter

    from wsfs.contract import SubmittedRequest, Write

    body = {
        "op": "write",
        "transaction": str(uuid4()),
        "id": str(uuid4()),
        "content_version": str(uuid4()),
        "content": {"type": "text", "content": "print(1)\n"},
        "draft": False,
    }
    write = TypeAdapter(SubmittedRequest).validate_python(body)
    assert isinstance(write, Write)
    assert write.shared is False


class _Everywhere(_Copies):
    """Standings for any number of rooms."""

    def __init__(self) -> None:
        self.held_rooms: dict[str, tuple[bool, str | None]] = {}

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        return self.held_rooms.get(entry, (False, None))

    async def remember(self, entry: str, base: str | None) -> None:
        self.held_rooms[entry] = (True, base)


async def test_within_its_bounds_the_keeper_answers_as_the_unbounded_one_did(monkeypatch: Any) -> None:
    """The same notes, in the same order, to a bounded keeper and to one with
    no bounds at all (what `_own` was before it had a room limit): the same
    answer to "did the room write this?" for every version, and the same
    standing for every room, as long as no more than `_ROOMS` rooms and
    `_OWN` versions a room are in play -- late and repeated notes included.
    """
    import random

    import wsfs.keeper as kept

    rng = random.Random(7)
    rooms = [f"room-{i}" for i in range(kept._ROOMS)]
    notes: list[tuple[str, str]] = []
    written_versions: dict[str, list[str]] = {room: [] for room in rooms}
    for _ in range(20_000):
        room = rng.choice(rooms)
        if written_versions[room] and rng.random() < 0.3:
            version = rng.choice(written_versions[room])  # a late or repeated note
        elif len(written_versions[room]) < kept._OWN:
            version = f"{room}/v{len(written_versions[room])}"
            written_versions[room].append(version)
        else:
            continue
        notes.append((room, version))

    async def run(bounded_answers: bool) -> tuple[list[bool], dict[str, tuple[bool, str | None]]]:
        if not bounded_answers:
            monkeypatch.setattr(kept, "_ROOMS", 10**9)
            monkeypatch.setattr(kept, "_OWN", 10**9)
        standings = _Everywhere()
        keeper = Keeper(collaboration=_Room(), files=_File(), standings=standings)
        for room, version in notes:
            await keeper.note_stored(room, version)
        monkeypatch.undo()
        answers = [keeper._is_written_by_room(room, v) for room in rooms for v in written_versions[room] + [f"{room}/stranger"]]
        return answers, standings.held_rooms

    bounded_answers, unbounded_answers = await run(True), await run(False)
    assert bounded_answers == unbounded_answers
    assert sum(bounded_answers[0]) == sum(len(v) for v in written_versions.values())


async def test_the_rooms_written_longest_ago_are_forgotten_first(monkeypatch: Any) -> None:
    import wsfs.keeper as kept

    monkeypatch.setattr(kept, "_ROOMS", 3)
    keeper = Keeper(collaboration=_Room(), files=_File(), standings=_Everywhere())
    for room in ("a", "b", "c"):
        await keeper.note_stored(room, f"{room}1")
    await keeper.note_stored("a", "a2")  # a is written again: now the most recent
    await keeper.note_stored("d", "d1")  # one room too many: b, the oldest, goes

    assert keeper._is_written_by_room("a", "a1") and keeper._is_written_by_room("a", "a2")
    assert not keeper._is_written_by_room("b", "b1")
    assert keeper._is_written_by_room("c", "c1") and keeper._is_written_by_room("d", "d1")
    assert len(keeper._own) == 3


async def test_a_room_keeps_only_its_latest_writes(monkeypatch: Any) -> None:
    import wsfs.keeper as kept

    keeper = Keeper(collaboration=_Room(), files=_File(), standings=_Everywhere())
    for i in range(kept._OWN + 5):
        await keeper.note_stored("a", f"v{i}")
    assert not keeper._is_written_by_room("a", "v4")
    assert keeper._is_written_by_room("a", "v5") and keeper._is_written_by_room("a", f"v{kept._OWN + 4}")
