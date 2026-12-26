"""A collaboration service that comes back holding less than it was given.

Y-Sweet restarted, even politely, comes back with each room as it last wrote
it to its store; one whose store was lost comes back with none; and nothing
says so. Whoever opens the file next must find in the room everything the file
says, once, whatever their browser kept of the room before (`Keeper.check`).
And what the room holds that the file never had must still be there to store.

No database: the services, file and table of rooms of `keeper.py`'s tests.
Every test runs against each service.
"""

from __future__ import annotations

import asyncio
import contextlib
import random
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from pycrdt import Doc, Text

from wsfs import keeper as keeping
from wsfs.collaboration import InMemory, Liveblocks, ServiceAway, YSweet
from wsfs.keeper import Keeper
from wsfs.minted import mint
from wsfs.room_loss import is_within, text_in
from wsfs.rooms import CONTENT

from .keeper import ENTRY, _doc, _File, _Standings, _StubbedLiveblocks, _StubbedYSweet

QUIET = 0.03


@pytest.fixture(autouse=True)
def _soon(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(keeping, "_QUIET", QUIET)


@pytest.fixture(params=["in-memory", "y-sweet, stubbed", "liveblocks, stubbed"])
def world(request: pytest.FixtureRequest) -> "_World":
    if request.param == "in-memory":
        memory = InMemory()
        return _World(memory, memory.rooms)
    if request.param == "y-sweet, stubbed":
        stub = _StubbedYSweet()
        return _World(YSweet("ys://127.0.0.1:8080", transport=httpx.MockTransport(stub)), stub.rooms)
    stub = _StubbedLiveblocks()
    return _World(Liveblocks("sk_test", transport=httpx.MockTransport(stub)), stub.rooms)


class _World:
    """One file, its room, and the service that carries it."""

    room: str = ENTRY
    """What the service knows the room by."""

    def __init__(self, service: Any, rooms: dict[str, Doc[Any]]) -> None:
        self.rooms = rooms
        self.file, self.standings, self.service = _File(), _Standings(), service
        self.keeper = Keeper(collaboration=service, files=self.file, standings=self.standings)
        self._late: list[Callable[[], Awaitable[None]]] = []

    def text(self) -> str:
        return text_in(self.rooms[self.room].get_update()) if self.room in self.rooms else ""

    def store(self, text: str) -> str:
        """A program writes the file, outside its room."""
        version = f"v{len(self.file.versions) + 1}"
        self.file.store(version, text)
        return version

    async def quiet(self) -> None:
        """Long enough for the room's copy to be taken."""
        await asyncio.sleep(QUIET * 1.5)
        while self.keeper._copying:
            await asyncio.sleep(QUIET / 5)

    def fails(self, call: str, *, when: str, times: int = 1) -> None:
        """The next `times` the service is sent an update, or the table a
        standing (`call`), it is an error, though it is done all the same
        (`when` is "after") or later on ("late", which `catch_up` does)."""
        part = self.service if call == "send" else self.standings
        real, left = getattr(part, call), [times]

        async def failing(*given: Any) -> None:
            if not left[0]:
                return await real(*given)
            left[0] -= 1
            if when == "after":
                await real(*given)
            elif when == "late":
                self._late.append(lambda: real(*given))
            raise ServiceAway("ReadTimeout") if call == "send" else ConnectionError("the database is away")

        setattr(part, call, failing)

    async def catch_up(self) -> None:
        while self._late:
            await self._late.pop()()

    def restart_backend(self) -> None:
        self.keeper = Keeper(collaboration=self.service, files=self.file, standings=self.standings)
        self.keeper._started -= QUIET

    # -- what a service does --

    def written_to_disk(self) -> bytes:
        return self.rooms[self.room].get_update()

    def go_back(self, to: bytes) -> None:
        self.rooms[self.room] = Doc()
        self.rooms[self.room].apply_update(to)

    def lose_the_room(self) -> None:
        del self.rooms[self.room]

    def blank_the_room(self) -> None:
        self.rooms[self.room] = Doc()

    def ways_to_lose_it(self, on_disk: bytes) -> list[Callable[[], None]]:
        return [self.lose_the_room, self.blank_the_room, lambda: self.go_back(on_disk)]


class _Browser:
    """One browser with the file open, and its own copy of the room."""

    def __init__(self, world: _World) -> None:
        self.world = world
        self.doc = _doc()
        self.doc[CONTENT] = Text()

    async def open(self) -> "_Browser":
        """As `Rooms.open` does it: `POST .../open` (`check`), then synced."""
        assert await self.world.keeper.check(ENTRY) == self.world.standings.base
        self.sync()
        return self

    def sync(self) -> None:
        room = self.world.rooms[self.world.room]
        self.doc.apply_update(room.get_update())
        room.apply_update(self.doc.get_update())

    def type(self, text: str, at: int | None = None) -> None:
        self.doc[CONTENT].insert(len(self.text().encode()) if at is None else at, text)

    def text(self) -> str:
        return str(self.doc[CONTENT])

    def replace(self, old: str, new: str) -> None:
        at = len(self.text()[: self.text().index(old)].encode())
        del self.doc[CONTENT][at : at + len(old.encode())]
        self.type(new, at)

    def save(self, *, syncs: bool = True, version: str | None = None, text: str | None = None) -> None:
        """The room's own store, as `apply_within` lands it: of what the browser
        holds, unless that is a save of an earlier `text`, sent only now."""
        if syncs:
            self.sync()
        version = version or f"v{len(self.world.file.versions) + 1}"
        self.world.keeper.expect_own(ENTRY, version)
        self.world.file.store(version, self.text() if text is None else text)
        self.world.standings.base = version
        self.world.keeper.stand_at(ENTRY, version, self.doc.get_state())


async def _a_session(world: _World) -> tuple[_Browser, bytes]:
    """A student opens a starter file, types and stores, and is done. What the
    service had written to its store part way through is handed back."""
    world.store("def f():\n    pass\n")
    student = await _Browser(world).open()
    student.type("# first\n")
    student.save()
    on_disk = world.written_to_disk()
    student.type("# last\n")
    student.save()
    return student, on_disk


DONE = "def f():\n    pass\n# first\n# last\n"


async def test_a_room_that_went_back_is_put_forward_before_anybody_joins(world: _World) -> None:
    student, on_disk = await _a_session(world)
    await world.quiet()
    world.go_back(on_disk)

    assert (await _Browser(world).open()).text() == DONE
    student.sync()  # the student's own browser comes back with all of it
    assert world.text() == DONE == student.text()


async def test_a_blank_room_is_filled_again_and_no_old_copy_doubles_it(world: _World) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    for lose in (world.blank_the_room, world.lose_the_room):
        lose()
        assert (await _Browser(world).open()).text() == DONE
        student.sync()
        assert world.text() == DONE


async def test_a_room_remembered_as_current_is_read_all_the_same(world: _World) -> None:
    """The service restarts and this process does not, so everything it
    remembers says the room is where its file is. That is no answer to
    somebody opening it."""
    _, on_disk = await _a_session(world)
    await world.quiet()
    for lose in (lambda: world.go_back(on_disk), world.lose_the_room, world.blank_the_room):
        lose()
        assert world.keeper._room_states[ENTRY] == (True, world.file.head)
        assert await world.keeper.ensure(ENTRY) == world.file.head
        assert world.text() != DONE, "nothing but opening it looks"
        assert await world.keeper.check(ENTRY) == world.file.head
        assert world.text() == DONE


async def test_a_lost_room_nobody_typed_in_is_seeded_as_it_was(world: _World) -> None:
    starter = world.store("starter\n")
    reader = await _Browser(world).open()
    await world.quiet()
    assert world.standings.copy is None, "a seed is not worth keeping"
    world.lose_the_room()
    assert (await _Browser(world).open()).text() == "starter\n"
    reader.sync()
    assert world.text() == "starter\n"
    assert world.standings.base == starter


async def test_a_program_s_write_finds_a_lost_room_and_fills_it_first(world: _World) -> None:
    """Carried into a blank room, the write's own line was all the file then
    said, once somebody opened it."""
    student, _ = await _a_session(world)
    await world.quiet()
    world.lose_the_room()
    version = world.store(DONE + "print(f())\n")
    assert await world.keeper.ensure(ENTRY) == version
    assert world.text() == DONE + "print(f())\n"
    student.sync()
    assert world.text() == DONE + "print(f())\n"


async def test_typing_nobody_stored_is_still_there(world: _World) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# not stored\n", at=0)
    student.sync()  # it reached the room, and the tab died

    assert (await _Browser(world).open()).text() == "# not stored\n" + DONE


@pytest.mark.parametrize("typed_in", [True, False])
@pytest.mark.parametrize("sends", ["the whole document", "the rest of it"])
@pytest.mark.parametrize("saved", [True, False])
async def test_typing_while_the_service_is_away_is_there_next_time_once(
    world: _World, typed_in: bool, sends: str, saved: bool
) -> None:
    """The browser can reach this host and not the service. It hands over what
    it typed, saves it or does not, and is closed. That is there for whoever
    opens the file next, and once when the browser comes back with its own
    copy. Saved and not handed over, it was there twice."""
    if typed_in:
        student, _ = await _a_session(world)
    else:  # so there is no copy to add to
        world.store(DONE)
        student = await _Browser(world).open()
    await world.quiet()
    confirmed = student.doc.get_state()
    student.type("# during the outage\n")

    async def is_away(*_: Any) -> None:
        raise httpx.ConnectError("All connection attempts failed")

    world.service.send = world.service.document = is_away
    if saved:
        student.save(syncs=False)
    update = student.doc.get_update() if sends == "the whole document" else student.doc.get_update(confirmed)
    if saved and not typed_in and sends == "the rest of it":
        # The room holds its seed and nothing else, and the save has moved the
        # version that says which seed. The browser is told, as when nothing
        # was kept. It sends the rest alone only as its page goes, within a
        # second of the first words typed in the room.
        with pytest.raises(httpx.ConnectError):
            await world.keeper.hand_over(ENTRY, update)
        return
    await world.keeper.hand_over(ENTRY, update)
    await world.quiet()
    del world.service.send, world.service.document

    for _ in range(2):
        assert (await _Browser(world).open()).text() == DONE + "# during the outage\n"
    student.sync()
    assert world.text() == DONE + "# during the outage\n"


async def test_typing_that_waits_its_turn_behind_somebody_opening_the_file_is_there_once(world: _World) -> None:
    """The service hangs for two minutes, and what this host was asked for in
    the meantime waits in line: Bo, who opens the file, and behind him what Ada
    typed, whose save has landed. Bo's look found the room without her words and
    put them in by the file's text, and then her own went in beside them. On a
    whiteboard that left a file nobody could read, or draw on."""
    ada, _ = await _a_session(world)
    await world.quiet()
    async with world.keeper._alone_with(ENTRY):  # whoever is being served hangs
        opening = asyncio.create_task(world.keeper.check(ENTRY))
        await asyncio.sleep(0)
        ada.type("# as the service hung\n")
        handing = asyncio.create_task(world.keeper.hand_over(ENTRY, ada.doc.get_update()))
        ada.save(syncs=False)
        nonsense = asyncio.create_task(world.keeper.hand_over(ENTRY, b"nonsense"))
        await asyncio.sleep(QUIET * 1.2)
    _ = await asyncio.gather(opening, handing)
    _ = await asyncio.gather(nonsense, return_exceptions=True)
    assert world.text() == DONE + "# as the service hung\n"
    assert not world.keeper._handed


async def test_an_open_tab_comes_back_to_its_own_words_however_long_the_outage(world: _World) -> None:
    """The service confirms the last words, loses them, and is away for longer
    than a room is waited for. The tab hands over what it has as its connection
    drops (`RoomStore.handOverWhatMayBeLost`); without that, the words had been
    put back from the file's text by the time the tab was let in with its own."""
    student, on_disk = await _a_session(world)

    async def is_away(*_: Any) -> None:
        raise httpx.ConnectError("All connection attempts failed")

    world.service.send = world.service.document = is_away
    await world.keeper.hand_over(ENTRY, student.doc.get_update())
    await world.quiet()
    world.go_back(on_disk)
    del world.service.send, world.service.document

    _ = await world.keeper.check(ENTRY)  # it asks for a token
    student.sync()
    assert world.text() == DONE


async def test_a_room_lost_as_soon_as_it_was_typed_in_does_not_say_the_file_twice(world: _World) -> None:
    """The first words ever typed into a file, stored, the tab closed, and the
    service crashes having written down nothing of the room. Filled again from
    the file, it holds other characters than the browser that comes back."""
    world.store("def f():\n    pass\n")
    student = await _Browser(world).open()
    student.type("# first\n")
    student.save()
    await asyncio.sleep(QUIET / 3)  # long before the room is quiet
    world.lose_the_room()
    assert (await _Browser(world).open()).text() == "def f():\n    pass\n# first\n"
    _ = await student.open()
    assert world.text() == "def f():\n    pass\n# first\n"


async def test_the_rest_of_the_typing_is_kept_though_the_copy_is_older(world: _World) -> None:
    """The page goes during the outage, and hands over what the service had not
    confirmed. That follows words it had confirmed a moment before, which this
    host had not copied yet: kept in a document of its own it was dropped, and
    the client told that it was kept."""
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# confirmed\n")
    student.save()
    confirmed = student.doc.get_state()
    student.type("# during the outage\n")

    async def is_away(*_: Any) -> None:
        raise httpx.ConnectError("All connection attempts failed")

    world.service.send = world.service.document = is_away
    for _ in range(2):  # sent again, it is kept once
        await world.keeper.hand_over(ENTRY, student.doc.get_update(confirmed))
    student.save(syncs=False)
    await world.quiet()
    del world.service.send, world.service.document

    whole = DONE + "# confirmed\n# during the outage\n"
    assert (await _Browser(world).open()).text() == whole
    student.sync()
    assert world.text() == whole


async def test_an_update_there_is_nothing_to_keep_with_is_refused_as_before(world: _World) -> None:
    """A room nobody filled, or one whose first text was put there by an older
    version of this host: the browser is told, and has its draft."""
    world.store(DONE)
    stranger = _Browser(world)
    stranger.type("one\n")
    confirmed = stranger.doc.get_state()
    stranger.type("two\n")

    async def is_away(*_: Any) -> None:
        raise httpx.ConnectError("All connection attempts failed")

    _ = await world.keeper.check(ENTRY)
    world.service.send = is_away
    with pytest.raises(httpx.ConnectError):
        await world.keeper.hand_over(ENTRY, stranger.doc.get_update(confirmed))
    assert world.standings.copy is None


async def test_both_sides_changed_and_both_are_there(world: _World) -> None:
    """The service went back, a program wrote the file, and a browser that was
    offline comes with typing nobody has seen."""
    student, on_disk = await _a_session(world)
    offline = await _Browser(world).open()
    offline.type("# offline\n", at=0)
    await world.quiet()
    world.go_back(on_disk)
    world.store(DONE + "# program\n")

    await offline.open()
    assert offline.text() == "# offline\n" + DONE + "# program\n"
    student.sync()
    assert world.text() == offline.text()


async def test_text_somebody_deleted_stays_deleted(world: _World) -> None:
    """All of it, even: a room whose text was taken out is not a lost one."""
    student, _ = await _a_session(world)
    await world.quiet()
    del student.doc[CONTENT][0 : len(DONE)]
    student.sync()
    assert (await _Browser(world).open()).text() == ""


async def test_text_deleted_before_a_copy_was_taken_stays_deleted(world: _World) -> None:
    """The deletion reached the service, and the connection went before the
    save of it reached this host. The room says less than its file, and has no
    copy that new, as one that went back does. But it holds all the characters
    that the browser had when it stored the file."""
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# a slip\n")
    student.save()
    del student.doc[CONTENT][len(DONE) : len(DONE) + len("# a slip\n")]
    student.sync()

    await world.quiet()
    assert world.text() == DONE
    assert (await _Browser(world).open()).text() == DONE  # nor does whoever comes next bring it back


@pytest.mark.parametrize("deleted", ["before the program's write", "after it"])
async def test_a_line_deleted_as_a_program_writes_stays_deleted(world: _World, deleted: str) -> None:
    """A classmate's program writes the file between a student's save and their
    deletion of what they saved. The file then says the deleted line at a
    version no browser stored, and the room doesn't. Taken for a room that went
    back, the line was put in again, in the middle of the next one typed."""
    slip = "# why is this one always zero here\n"
    student, _ = await _a_session(world)
    await world.quiet()
    student.type(slip)
    student.save()

    def delete() -> None:
        at = student.text().index(slip)
        del student.doc[CONTENT][at : at + len(slip)]
        student.sync()

    if deleted == "before the program's write":
        delete()
    world.store("# by a program\n" + DONE + slip)
    _ = await world.keeper.ensure(ENTRY)
    if deleted == "after it":
        student.sync()
        delete()
    student.type("# count the")
    student.sync()

    await world.quiet()
    student.type(" names\n")
    assert (await _Browser(world).open()).text() == "# by a program\n" + DONE + "# count the"
    student.sync()
    assert world.text() == "# by a program\n" + DONE + "# count the names\n"


@pytest.mark.parametrize("written", ["at once", "a while later"])
async def test_a_line_still_to_come_as_a_program_writes_is_there_once(world: _World, written: str) -> None:
    """A save arrived and the document it was made from did not, and then a
    program wrote the file. The browser is still the one to bring its line."""
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# typed as the connection went\n")
    student.save(syncs=False)
    if written == "a while later":
        await world.quiet()
    world.store("# by a program\n" + DONE + "# typed as the connection went\n")
    _ = await world.keeper.ensure(ENTRY)
    await world.quiet()

    student.sync()
    whole = "# by a program\n" + DONE + "# typed as the connection went\n"
    assert (await _Browser(world).open()).text() == whole == world.text()


async def test_a_program_s_write_that_the_service_lost_is_put_back(world: _World) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# one more\n")
    student.save()
    on_disk = world.written_to_disk()
    world.store("# by a program\n" + DONE + "# one more\n")
    _ = await world.keeper.ensure(ENTRY)
    world.go_back(on_disk)
    assert (await _Browser(world).open()).text() == "# by a program\n" + DONE + "# one more\n"


@pytest.mark.parametrize("fails", ["the answer", "the standing"])
@pytest.mark.parametrize(
    ("old", "new"),
    [
        pytest.param("for item in items", "for one in items", id="changed"),
        pytest.param("for item in items:\n    print(item)\n", "", id="deleted"),
        pytest.param("print(item)\n", "print(item)\n    print(one, two)\n", id="added to"),
    ],
)
async def test_a_write_that_was_sent_and_not_heard_of_is_carried_once(
    world: _World, fails: str, old: str, new: str
) -> None:
    """The service takes the tutor's write in and the request times out, or the
    database won't take the room's new standing. Somebody has changed what the
    tutor wrote by the time the write is seen to again: worked out anew, it
    was there twice, or back after they had deleted it."""
    student, _ = await _a_session(world)
    await world.quiet()
    if fails == "the answer":
        world.fails("send", when="after")
    else:
        world.fails("remember", when="never")
    version = world.store(DONE + "for item in items:\n    print(item)\n")
    with pytest.raises((ServiceAway, ConnectionError)):
        await world.keeper.ensure(ENTRY)
    student.sync()
    student.replace(old, new)
    student.sync()

    for ask in (world.keeper.ensure, world.keeper.check):
        assert await ask(ENTRY) == version == world.standings.base
        assert world.text() == student.text()
    assert not world.keeper._carried


@pytest.mark.parametrize("room", ["as it was", "typed in", "gone back"])
async def test_a_write_the_service_takes_in_late_is_carried_once(world: _World, room: str) -> None:
    """Given up on, and carried again before the service gets to the first."""
    student, on_disk = await _a_session(world)
    await world.quiet()
    world.fails("send", when="late")
    version = world.store(DONE + "print(f())\n")
    with pytest.raises(ServiceAway):
        await world.keeper.ensure(ENTRY)
    if room == "typed in":  # then it is late no more: the retry is minutes behind it
        await world.catch_up()
        student.type("# typed\n", 0)
        student.sync()
    if room == "gone back":
        world.go_back(on_disk)
    assert await world.keeper.ensure(ENTRY) == version
    await world.catch_up()
    student.sync()
    assert world.text() == student.text() == "# typed\n" * (room == "typed in") + DONE + "print(f())\n"


async def test_a_write_the_service_never_took_in_is_not_said_beside_the_same_text(world: _World) -> None:
    """What was worked out before is not sent blindly: a browser has brought
    the same line meanwhile."""
    student, _ = await _a_session(world)
    await world.quiet()
    world.fails("send", when="never")
    version = world.store(DONE + "# from a page that closed\n")
    with pytest.raises(ServiceAway):
        await world.keeper.ensure(ENTRY)
    student.type("# from a page that closed\n")
    student.sync()
    assert await world.keeper.ensure(ENTRY) == version
    assert world.text() == DONE + "# from a page that closed\n"


async def test_a_line_typed_in_place_of_a_deleted_one_survives_the_room_going_back(world: _World) -> None:
    """The room as it was between the two said what no version of the file
    did. Kept as the copy, it took the old line out of a room that had gone
    back, and what was left was nearer to the file than to anything before it:
    the new line, being the shorter, was not missed."""
    old, new = "    pass  # your code here\n", "    return 3.14 * r * r\n"
    world.store("def area(r):\n" + old)
    student = await _Browser(world).open()
    student.type("# Ana\n", 0)
    student.save()
    await world.quiet()
    student.type("# period 3\n")
    student.save()
    on_disk = world.written_to_disk()
    at = len("# Ana\ndef area(r):\n")
    del student.doc[CONTENT][at : at + len(old)]
    student.sync()
    await world.quiet()  # no save of the deletion has come
    student.type(new, at)
    student.save()

    world.go_back(on_disk)
    assert new in (await _Browser(world).open()).text()


async def test_a_browser_still_to_bring_what_it_stored_finds_it_there_once(world: _World) -> None:
    """A save arrived and the document it was made from did not, the connection
    being cut between the two. Taking its copy of the room a few seconds later,
    this host put the text in itself, as characters of its own; then the
    browser was back with the ones that were typed."""
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# typed as the connection went\n")
    student.save(syncs=False)
    await world.quiet()

    student.sync()
    assert (await _Browser(world).open()).text() == DONE + "# typed as the connection went\n"

    # One that never comes back is not waited for by whoever opens the file.
    student.type("# and lost\n")
    student.save(syncs=False)
    await world.quiet()
    assert (await _Browser(world).open()).text() == DONE + "# typed as the connection went\n# and lost\n"


async def test_a_member_s_look_leaves_the_file_alone_until_its_author_is_back(
    world: _World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ada's save arrives and the document it was made from does not. Bo, who
    has the file open and types nothing, sees that the file and the room
    differ, and stores what the room says. That took Ada's line out of the
    file, and the room's standing moved past it, so nobody ever put it back."""
    ada, _ = await _a_session(world)
    bo = await _Browser(world).open()
    await world.quiet()
    ada.type("# Ada's last line\n")
    ada.save(syncs=False)
    assert not await world.keeper.is_whole(ENTRY), "Bo stores nothing yet"
    await world.quiet()
    assert not await world.keeper.is_whole(ENTRY), "nor later"
    ada.sync()
    assert await world.keeper.is_whole(ENTRY)
    bo.sync()
    assert bo.text() == DONE + "# Ada's last line\n"

    # Bo's own deletion, not stored yet, is not something the room lacks.
    del bo.doc[CONTENT][: len("def f():\n")]
    bo.sync()
    assert await world.keeper.is_whole(ENTRY)
    bo.save()
    await world.quiet()

    # Ada is not waited for for ever.
    ada.sync()
    ada.type("# and lost\n")
    ada.save(syncs=False)
    monkeypatch.setattr(keeping, "_AWAY", QUIET)
    await world.quiet()
    assert await world.keeper.is_whole(ENTRY)
    bo.sync()
    assert bo.text() == DONE[len("def f():\n") :] + "# Ada's last line\n# and lost\n"


_SHORTENED = {
    "an expression": ("total = price * count - discount\n", "total = count\n"),
    "a placeholder": ("return None  # replace with your answer\n", "return answer\n"),
    "a comment": ("# TODO: explain here why the loop ends\n", "# explain the loop\n"),
}
"""What was there, and what was typed in its place: shorter, with its letters
all in the old line, in that order."""
assert all(is_within(new, old) for old, new in _SHORTENED.values())


async def _a_shortened_line(world: _World, line: str) -> tuple[_Browser, _Browser, str]:
    """Ada's save says a line anew, and the document it was made from doesn't
    arrive. Beside her, somebody who has the file open, and the file's text."""
    old, new = _SHORTENED[line]
    world.store("def f():\n    pass\n" + old)
    ada = await _Browser(world).open()
    ada.type("# Ada\n", 0)
    ada.save()
    bo = await _Browser(world).open()
    await world.quiet()
    ada.replace(old, new)
    ada.save(syncs=False)
    return ada, bo, ada.text()


@pytest.mark.parametrize("line", _SHORTENED)
async def test_a_line_made_shorter_is_still_to_come(world: _World, line: str) -> None:
    """Looked for letter by letter, the new line was in the old one, and so the
    room had all its file says. A classmate's page then stored the old line
    over the new, and nobody put it back."""
    ada, bo, text = await _a_shortened_line(world, line)
    assert not await world.keeper.is_whole(ENTRY)
    await world.quiet()
    assert not await world.keeper.is_whole(ENTRY)
    assert world.standings.copy is not None and world.standings.copy.version != world.file.head
    ada.sync()
    bo.sync()
    assert await world.keeper.is_whole(ENTRY)
    assert bo.text() == world.text() == text


@pytest.mark.parametrize("line", _SHORTENED)
@pytest.mark.parametrize("went_back", [False, True], ids=["never arrived", "the service went back"])
async def test_whoever_opens_the_file_finds_a_line_made_shorter(world: _World, line: str, went_back: bool) -> None:
    ada, _, text = await _a_shortened_line(world, line)
    if went_back:
        before = world.written_to_disk()
        ada.sync()
        world.go_back(before)
    await world.quiet()
    for _ in range(2):
        assert (await _Browser(world).open()).text() == text
        await world.quiet()


async def test_a_deletion_still_to_come_is_not_stored_back(world: _World, monkeypatch: pytest.MonkeyPatch) -> None:
    """Every character Ada's document had is in the room, and one line too many."""
    line = "# wrong\n"
    world.store("keep\n" + line + "keep too\n")
    ada = await _Browser(world).open()
    ada.type("# Ada\n", 0)
    ada.save()
    bo = await _Browser(world).open()
    await world.quiet()
    ada.replace(line, "")
    ada.save(syncs=False)
    assert not await world.keeper.is_whole(ENTRY), "Bo stores nothing yet"
    cy = await _Browser(world).open()  # who is not kept waiting
    await world.quiet()
    assert world.standings.copy is not None and world.standings.copy.version != world.file.head
    ada.sync()
    assert await world.keeper.is_whole(ENTRY)
    for one in (bo, cy):
        one.sync()
        assert one.text() == "# Ada\nkeep\nkeep too\n"

    # What Bo typed and hasn't stored is not taken for something Ada deleted.
    bo.type("# Bo\n")
    bo.sync()
    assert await world.keeper.is_whole(ENTRY)
    bo.save()

    # And Ada is not waited for for ever.
    ada.sync()
    ada.replace("keep too\n", "")
    ada.save(syncs=False)
    assert not await world.keeper.is_whole(ENTRY)
    monkeypatch.setattr(keeping, "_AWAY", QUIET)
    await world.quiet()
    assert await world.keeper.is_whole(ENTRY)


async def test_a_room_that_lost_what_was_stored_is_brought_forward_all_the_same(world: _World) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    on_disk = world.written_to_disk()
    student.type("# one more\n")
    student.save()
    world.go_back(on_disk)
    await world.quiet()
    # Not before somebody opens it: the browser that typed it may bring it yet.
    assert (await _Browser(world).open()).text() == DONE + "# one more\n"


# -- when the backend had no time to take a copy ---------------------------------------


async def test_a_room_that_went_back_with_no_copy_is_judged_by_its_text(world: _World) -> None:
    student, on_disk = await _a_session(world)
    world.keeper._copying[ENTRY].cancel()  # the backend stopped as well
    world.restart_backend()
    world.go_back(on_disk)
    assert world.standings.copy is None

    assert (await _Browser(world).open()).text() == DONE
    await world.quiet()
    assert world.standings.copy is not None
    assert world.standings.copy.version == world.standings.base
    for _ in range(3):  # and the copy is of what the service holds, not of what it was sent
        assert (await _Browser(world).open()).text() == DONE


@pytest.mark.parametrize("by", ["a classmate", "a program"])
async def test_a_line_missing_from_the_save_of_somebody_who_never_got_it_is_not_deleted(world: _World, by: str) -> None:
    """The service stops reaching Ada's browser, and it takes some seconds to
    notice. It hears of a line somebody else stored, but not the line, and
    stores the file without it. What Ada typed isn't in the room yet, so the
    room says less than its file. Whoever opened the file then had the line
    taken out of the room, which was the last to have it."""
    _ = await _a_session(world)
    ada, bo = await _Browser(world).open(), await _Browser(world).open()
    await world.quiet()
    if by == "a program":
        world.store("# not Ada's\n" + DONE)
        assert await world.keeper.ensure(ENTRY) == world.file.head
    else:
        bo.type("# not Ada's\n", at=0)
        bo.save()
    ada.type("# Ada's\n")
    ada.save(syncs=False)

    assert (await _Browser(world).open()).text().count("# not Ada's\n") == 1
    ada.sync()
    assert world.text().count("# not Ada's\n") == 1
    assert "# Ada's\n" in world.text()


async def test_a_line_typed_as_somebody_opens_the_file_stays_on_its_author_s_screen(world: _World) -> None:
    """Ada's save lands and the document it was made from never does: her laptop
    is shut. Bo types a line, and before it is stored somebody opens the file.
    Its letters could all be found in what Ada wrote, so the room was taken for
    one on its way to that, and Bo's line was taken out of it."""
    world.store("import math\n\n")
    ada, bo = await _Browser(world).open(), await _Browser(world).open()
    ada.type("# Ada\n", 0)
    ada.save()
    bo.sync()
    await world.quiet()
    ada.type("def mean(values):\n    return sum(values) / len(values)\n\nprint(mean([1, 2, 3]))\n")
    ada.save(syncs=False)
    await world.quiet()
    bo.type("print(1)\n")
    bo.sync()

    _ = await _Browser(world).open()
    bo.sync()
    assert sorted(bo.text().splitlines()) == sorted([*ada.text().splitlines(), "print(1)"])


async def test_a_save_sent_late_is_no_word_that_what_it_lacks_was_deleted(world: _World) -> None:
    """Ada types and loses her connection. Bo adds two lines, and deletes one
    that no save says is gone. Ada's save then lands over Bo's, without his
    lines, which the room has. The backend restarts, finds a room that isn't
    what its file says, and must not take Bo's lines for deleted ones."""
    minutes = [str(mint(datetime(2026, 1, 5, 10, minute, tzinfo=UTC))) for minute in range(4)]
    world.store("one\ntwo\nthree\n")
    ada, bo = [await _Browser(world).open() for _ in range(2)]
    bo.save(version=minutes[0])
    ada.type("Ada's\n")
    typed_by_ada = ada.text()
    for minute in (2, 3):
        bo.type(f"Bo's at {minute}\n")
        bo.save(version=minutes[minute])
    del bo.doc[CONTENT][len("one\n") : len("one\ntwo\n")]
    bo.sync()
    ada.save(version=minutes[1], text=typed_by_ada)
    await world.quiet()
    world.restart_backend()

    text = (await _Browser(world).open()).text()
    assert sorted(text.splitlines()) == ["Ada's", "Bo's at 2", "Bo's at 3", "one", "three"]


async def test_a_room_whose_writer_is_coming_back_waits_for_them(world: _World) -> None:
    """Brought forward by its text at once, it would be told the same again by
    the tab that wrote it, in other characters."""
    student, on_disk = await _a_session(world)
    world.go_back(on_disk)  # a moment after the last save
    opening = asyncio.create_task(_Browser(world).open())
    await asyncio.sleep(QUIET / 3)
    student.sync()  # reconnected
    assert (await opening).text() == DONE == world.text()


async def test_a_copy_that_could_not_be_taken_loses_nothing(world: _World) -> None:
    student, on_disk = await _a_session(world)
    await world.quiet()
    copy = world.standings.copy

    async def fails(*_: Any) -> None:
        raise ConnectionError("the database is away")

    world.standings.keep = fails  # pyright: ignore[reportAttributeAccessIssue]
    student.type("# after\n")
    student.save()
    await world.quiet()
    assert world.standings.copy is copy and not world.keeper._copying
    world.go_back(on_disk)
    del world.standings.keep
    assert (await _Browser(world).open()).text() == DONE + "# after\n"


async def test_saves_in_a_row_are_copied_once_after_the_first(world: _World) -> None:
    kept = list[str]()
    keep = world.standings.keep

    async def counted(entry: str, copy: Any) -> None:
        kept.append(copy.version)
        await keep(entry, copy)

    world.standings.keep = counted  # pyright: ignore[reportAttributeAccessIssue]
    student, _ = await _a_session(world)
    first = world.standings.base
    for _ in range(10):
        await asyncio.sleep(QUIET / 10)
        student.type("x\n")
        student.save()
    await world.quiet()
    assert kept == [first, world.standings.base]


# -- everything at once ----------------------------------------------------------------


async def test_whatever_the_service_loses_each_line_is_there_once(world: _World) -> None:
    """People typing, offline and on, programs writing, and a service that goes
    back or loses the room at any moment its copy is not being waited for.
    Whoever opens the file finds every line it says, once, and every line a
    browser brought that nobody had stored."""
    for seed in range(8):
        world.rooms.clear()
        await _lose_at_random(_World(world.service, world.rooms), seed)


async def test_whatever_is_deleted_as_programs_write_stays_deleted(world: _World) -> None:
    """Nothing is lost here: people type and delete lines, some of it stored and
    some of it synced late, while programs write the file and copies are taken.
    Each line is there once at the end, and no deleted one is."""
    for seed in range(8):
        world.rooms.clear()
        await _delete_at_random(_World(world.service, world.rooms), seed)


async def test_whatever_the_service_does_and_calls_an_error_is_done_once(world: _World) -> None:
    """The same, with a service that fails every third time it is sent something,
    whether it has taken it in or not."""
    for seed in range(8):
        world.rooms.clear()
        await _delete_at_random(_World(world.service, world.rooms), seed, is_failing=True)


async def _delete_at_random(here: _World, seed: int, *, is_failing: bool = False) -> None:
    rng = random.Random(seed)
    send = here.service.send
    if is_failing:

        async def sometimes(room: str, update: bytes) -> None:
            does, says = rng.choice([(True, True), (True, True), (True, True), (True, True), (True, False), (False, False)])
            if does:
                await send(room, update)
            if not says:
                raise ServiceAway("ReadTimeout")

        here.service.send = sometimes

    async def settle() -> None:
        with contextlib.suppress(ServiceAway):
            _ = await here.keeper.ensure(ENTRY)

    alive, made = set[str](), 0

    def new_line() -> str:
        nonlocal made
        made += 1
        line = f"{made:03d} {rng.choice('abcdefgh') * rng.randint(1, 30)}\n"
        alive.add(line)
        return line

    here.store(new_line() + new_line())
    while here.standings.base != here.file.head:
        await settle()
    people = [await _Browser(here).open() for _ in range(3)]
    for _ in range(40):
        person = rng.choice(people)
        match rng.randrange(6):
            case 0 | 1:
                said = person.text().splitlines(True)
                person.type(new_line(), at=len("".join(said[: rng.randint(0, len(said))])))
            case 2:
                if said := person.text().splitlines(True):
                    n = rng.randrange(len(said))
                    at = len("".join(said[:n]))
                    del person.doc[CONTENT][at : at + len(said[n])]
                    alive.discard(said[n])
            case 3:  # a save, whose document comes later than it does
                while here.standings.base != here.file.head:  # until then it would be refused
                    await settle()
                person.sync()
                person.type(new_line())
                person.save(syncs=False)
            case 4:
                assert here.file.head is not None
                here.store(here.file.versions[here.file.head] + new_line())
                await settle()
            case _:
                person.sync()
                await here.quiet()
    for _ in range(2):
        for person in people:
            person.sync()
    await here.quiet()
    while here.standings.base != here.file.head:
        await settle()
    here.service.send = send
    assert sorted(here.text().splitlines(True)) == sorted(alive), seed


async def _lose_at_random(here: _World, seed: int) -> None:
    rng = random.Random(seed)
    lines = list[str]()

    def new_line() -> str:
        lines.append(f"{chr(97 + len(lines) % 26) * 3}{len(lines):03d}\n")
        return lines[-1]

    here.store(new_line() + new_line())
    people = [await _Browser(here).open() for _ in range(3)]
    on_disk = [here.written_to_disk()]
    for _ in range(25):
        person = rng.choice(people)
        match rng.randrange(6):
            case 0 | 1 | 2:  # a person types at the start of a line, and it is stored or it is not
                said = person.text().splitlines(True)
                person.type(new_line(), at=len("".join(said[: rng.randint(0, len(said))])))
                if rng.random() < 0.6:
                    person.sync()
                    _ = await here.keeper.ensure(ENTRY)
                    person.save()
            case 3:
                assert here.file.head is not None
                here.store(here.file.versions[here.file.head] + new_line())
                _ = await here.keeper.ensure(ENTRY)
            case 4:
                on_disk.append(here.written_to_disk())
            case _:
                await here.quiet()
                rng.choice(here.ways_to_lose_it(rng.choice(on_disk)))()
                newcomer = await _Browser(here).open()
                assert here.file.head is not None
                stored = here.file.versions[here.file.head].splitlines(True)
                said = newcomer.text().splitlines(True)
                assert not [line for line in stored if said.count(line) != 1], (seed, said)
    for person in people:
        await person.open()
    await here.quiet()
    said = here.text().splitlines(True)
    assert sorted(said) == sorted(lines), seed
