"""A room whose file Y-Sweet can't read any more, and a Y-Sweet that can't read any.

A power cut or a full disk leaves the file of one room cut short. Y-Sweet then
answers 500 for that room, whatever it is asked, until somebody deletes the
file, and its student could never open theirs. It goes on in a new room,
with everything this host kept of the old one (`YSweet.begin_anew`).

Nor may one update that Y-Sweet refuses for its length keep anybody out of the
file (`test_an_update_the_service_refuses_shuts_nobody_out`).

A Y-Sweet that is down, starting, or without its disk answers in much the same
way for every room, and will have all of them again. There a new room would be
a mistake (`test_a_service_that_reads_no_room_is_waited_for`).
"""

from __future__ import annotations

import logging
from collections.abc import Callable

import httpx
import pytest
from pycrdt import Text

from wsfs.collaboration import RefusedUpdate, ServiceAway, YSweet
from wsfs.collaboration import ysweet
from wsfs.collaboration.generation import find_unsaved_rooms
from wsfs.rooms import CONTENT

from .keeper import ENTRY, _StubbedYSweet
from .lost_rooms import _a_session, _Browser, _lose_at_random, _soon, _World  # pyright: ignore[reportUnusedImport]


class _Names:
    """The names of rooms in the table, which outlive this process."""

    def __init__(self) -> None:
        self.kept: dict[str, str] = {}

    async def read(self) -> dict[str, str]:
        return dict(self.kept)

    async def remember(self, room: str, name: str) -> None:
        self.kept[room] = name


class _SweetWorld(_World):
    def __init__(self) -> None:
        self.stub, self.names = _StubbedYSweet(), _Names()
        super().__init__(self._connect(), self.stub.rooms)

    def _connect(self) -> YSweet:
        return YSweet("ys://127.0.0.1:8080", names=self.names, transport=httpx.MockTransport(self.stub))

    @property
    def room(self) -> str:  # pyright: ignore[reportIncompatibleVariableOverride]
        return self.names.kept.get(ENTRY, ENTRY)

    def restart_backend(self) -> None:
        self.service = self._connect()
        super().restart_backend()

    def damage_the_room(self) -> None:
        self.stub.damaged.add(self.room)

    def ways_to_lose_it(self, on_disk: bytes) -> list[Callable[[], None]]:
        return [self.damage_the_room, self.damage_the_room, *super().ways_to_lose_it(on_disk)]


@pytest.fixture(autouse=True)
def _at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ysweet, "_BETWEEN_LOOKS", 0.001)


@pytest.fixture
def world() -> _SweetWorld:
    return _SweetWorld()


WHOLE = "def f():\n    pass\n# first\n# last\n"


@pytest.mark.parametrize("restarted", [False, True], ids=["backend running", "backend restarted"])
async def test_a_room_that_can_t_be_read_goes_on_in_a_new_one(
    world: _SweetWorld, restarted: bool, caplog: pytest.LogCaptureFixture
) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# unsaved\n")  # in their browser, and nowhere else
    old = world.rooms[ENTRY].get_update()
    world.damage_the_room()
    if restarted:
        world.restart_backend()

    with caplog.at_level(logging.WARNING):
        teacher = await _Browser(world).open()
    assert teacher.text() == WHOLE
    assert world.room != ENTRY
    assert any(ENTRY in line and world.room in line for line in caplog.messages)

    # The tab that was open all along brings what only it had, once.
    student.sync()
    teacher.sync()
    assert student.text() == teacher.text() == WHOLE + "# unsaved\n"
    assert world.rooms[ENTRY].get_update() == old  # left as it was


async def test_everybody_after_goes_to_the_same_new_room(world: _SweetWorld) -> None:
    _ = await _a_session(world)
    await world.quiet()
    world.damage_the_room()
    first = await _Browser(world).open()
    room = world.room
    first.type("# more\n")
    first.save()
    await world.quiet()

    world.restart_backend()
    # Whatever becomes of the old one: put back by hand, it is behind this one.
    world.stub.damaged.clear()
    second = await _Browser(world).open()
    assert world.room == room
    assert second.text() == WHOLE + "# more\n"
    token = await world.service.token(ENTRY)
    assert token["docId"] == room


async def test_the_new_room_may_be_damaged_too(world: _SweetWorld) -> None:
    _ = await _a_session(world)
    await world.quiet()
    for _ in range(2):
        room = world.room
        world.damage_the_room()
        assert (await _Browser(world).open()).text() == WHOLE
        assert world.room != room


async def test_a_program_s_write_reaches_a_room_that_can_t_be_read(world: _SweetWorld) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    world.damage_the_room()
    _ = world.store(WHOLE + "# by a program\n")

    _ = await world.keeper.ensure(ENTRY)
    student.sync()
    assert student.text() == world.text() == WHOLE + "# by a program\n"


@pytest.mark.parametrize("known", [False, True], ids=["after a reset", "never filled"])
async def test_a_room_nobody_filled_may_be_damaged(world: _SweetWorld, known: bool) -> None:
    _ = world.store("print(1)\n")
    world.standings.created = known
    world.damage_the_room()
    assert (await _Browser(world).open()).text() == "print(1)\n"


async def test_what_a_tab_hands_over_is_kept_for_the_new_room(world: _SweetWorld) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    student.type("# handed over\n")
    world.damage_the_room()

    await world.keeper.hand_over(ENTRY, student.doc.get_update())
    assert (await _Browser(world).open()).text() == WHOLE + "# handed over\n"
    student.sync()
    assert student.text() == world.text() == WHOLE + "# handed over\n"


async def test_whatever_is_damaged_each_line_is_there_once() -> None:
    for seed in range(20):
        await _lose_at_random(_SweetWorld(), seed)


def _down(world: _SweetWorld) -> None:
    world.stub.is_down = True


def _without_its_store(world: _SweetWorld) -> None:
    world.stub.is_without_its_store = True


@pytest.mark.parametrize("failed", [_down, _without_its_store], ids=["down", "without its store"])
async def test_a_service_that_reads_no_room_is_waited_for(
    world: _SweetWorld, failed: Callable[[_SweetWorld], None]
) -> None:
    student, _ = await _a_session(world)
    await world.quiet()
    failed(world)
    with pytest.raises(ServiceAway):
        _ = await _Browser(world).open()

    world.stub.is_down = world.stub.is_without_its_store = False
    assert (await _Browser(world).open()).text() == WHOLE
    student.sync()
    assert student.text() == world.text() == WHOLE
    assert world.names.kept == {}


async def test_a_room_that_is_read_again_a_moment_later_is_kept(
    world: _SweetWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A store that is slow to come up fails one read and answers the next."""
    _ = await _a_session(world)
    await world.quiet()
    world.damage_the_room()
    looks = 0

    async def pass_the_time(_: float) -> None:
        nonlocal looks
        looks += 1
        if looks == 2:
            world.stub.damaged.clear()

    monkeypatch.setattr(ysweet.asyncio, "sleep", pass_the_time)
    assert (await _Browser(world).open()).text() == WHOLE
    assert world.names.kept == {}


async def test_a_reset_is_told_of_a_room_nobody_can_read(world: _SweetWorld) -> None:
    """It may hold typing its file never got. Opening it once is what brings
    back all there is."""
    _ = await _a_session(world)
    world.damage_the_room()
    assert world.standings.base is not None
    assert await find_unsaved_rooms(world.service, world.file, [(ENTRY, world.standings.base)]) == [ENTRY]
    assert world.names.kept == {}


LONG = "x" * 5_000 + "\n"


async def test_an_update_the_service_refuses_shuts_nobody_out(world: _SweetWorld) -> None:
    """A long paste, handed over while its author's own connection was down.
    Kept as if the service were away, it was sent and refused again each time
    anybody opened the file, and nobody could."""
    student, _ = await _a_session(world)
    await world.quiet()
    world.stub.most_bytes = 4_000
    student.type(LONG)
    with pytest.raises(RefusedUpdate):
        await world.keeper.hand_over(ENTRY, student.doc.get_update())
    for restarts in (False, True):
        if restarts:
            world.restart_backend()
        assert (await _Browser(world).open()).text() == WHOLE

    # What is short enough still goes that way, and the rest by their own connection.
    teacher = await _Browser(world).open()
    teacher.type("# short\n", at=0)
    await world.keeper.hand_over(ENTRY, teacher.doc.get_update())
    student.sync()
    assert student.text() == world.text() == "# short\n" + WHOLE + LONG


async def test_a_copy_the_service_refuses_shuts_nobody_out(world: _SweetWorld) -> None:
    """Handed over in pieces while the service was away, each of which it would
    have taken. The file opens without them, and they stay in the copy."""
    student, _ = await _a_session(world)
    await world.quiet()
    world.stub.most_bytes = 4_000
    world.stub.is_down = True
    for _ in range(3):
        before = student.doc.get_state()
        student.type("y" * 2_000 + "\n")
        await world.keeper.hand_over(ENTRY, student.doc.get_update(before))
    world.stub.is_down = False

    teacher = await _Browser(world).open()
    assert teacher.text() == WHOLE
    teacher.type("# more\n", at=0)
    teacher.save()
    await world.quiet()
    world.stub.most_bytes = None  # and started again with a longer limit
    whole = "# more\n" + WHOLE + ("y" * 2_000 + "\n") * 3
    assert (await _Browser(world).open()).text() == whole
    student.sync()
    assert world.text() == whole


async def test_a_file_that_lost_its_text_to_a_refusal_is_not_opened_without_it(world: _SweetWorld) -> None:
    """There the room lacks what the file says, and whoever joined it would
    store the file without that."""
    student, _ = await _a_session(world)
    student.type(LONG)
    student.save()
    await world.quiet()
    world.damage_the_room()
    world.stub.most_bytes = 4_000
    with pytest.raises(RefusedUpdate):
        _ = await _Browser(world).open()
    world.stub.most_bytes = None
    assert (await _Browser(world).open()).text() == WHOLE + LONG


async def test_a_write_the_service_refuses_gives_way_to_a_shorter_one(world: _SweetWorld) -> None:
    """What was sent is remembered until it is there (`Keeper._finish_carry`).
    One that never will be isn't, or the next version would never be sent."""
    student, _ = await _a_session(world)
    await world.quiet()
    world.stub.most_bytes = 4_000
    _ = world.store(WHOLE + LONG)
    for _ in range(2):
        with pytest.raises(RefusedUpdate):
            _ = await world.keeper.ensure(ENTRY)
    _ = world.store(WHOLE + "# short\n")
    _ = await world.keeper.ensure(ENTRY)
    student.sync()
    assert student.text() == WHOLE + "# short\n"


async def test_a_room_that_works_is_asked_for_by_its_file_s_id(world: _SweetWorld) -> None:
    student = await _Browser(world).open() if world.store("x = 1\n") else None
    assert student is not None
    assert set(world.rooms) == {ENTRY}
    assert str(world.rooms[ENTRY].get(CONTENT, type=Text)) == "x = 1\n"
