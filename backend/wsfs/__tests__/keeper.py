"""What the keeper carries into a room, and what it must not.

No database and no network: the room is a pycrdt document held here, the
file is whatever the test says it is. The claim that matters is about ORDER --
a settle that lands between a room's own write and the note about it must
find nothing to carry.

EVERY TEST RUNS THREE TIMES, once per service: the stand-in below, the
in-process `InMemory`, and `YSweet` talking to a stub of Y-Sweet's document API
(`_StubbedYSweet`). Whatever the service, a member typing is a change to the
document the service holds.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest
from pycrdt import Doc, Text

from wsfs.collaboration import InMemory, YSweet
from wsfs.keeper import Keeper
from wsfs.rooms import CONTENT, StoredFile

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


class _Standings:
    def __init__(self) -> None:
        self.base: str | None = None
        self.created = False

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        return (self.created, self.base)

    async def remember(self, entry: str, base: str | None) -> None:
        self.created = True
        self.base = base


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
            self._rooms[ENTRY] = Doc()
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

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST" and path == "/doc/new":
            self.rooms.setdefault(json.loads(request.content)["docId"], Doc())
            return httpx.Response(200, json={})
        room = path.split("/")[2]
        doc = self.rooms.setdefault(room, Doc())
        if request.method == "GET" and path.endswith("/as-update"):
            return httpx.Response(200, content=doc.get_update())
        if request.method == "POST" and path.endswith("/update"):
            doc.apply_update(request.content)
            return httpx.Response(200)
        return httpx.Response(404)


SERVICES = ("stand-in", "in-memory", "y-sweet, stubbed")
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


class _Meanwhile(_File):
    """A file whose `at` does `then` first, once: something happening while
    the keeper builds a carry."""

    def __init__(self, then: Any) -> None:
        super().__init__()
        self.then = then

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


async def test_a_hand_over_to_a_room_nobody_opened_creates_it_first() -> None:
    """A client that reached this host but not the service. The room may not
    exist yet, and a service refuses a write to a room nobody created."""
    keeper, room, _ = _keeper()
    member: Doc[Any] = _rooted(Doc())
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


class _Everywhere:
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
