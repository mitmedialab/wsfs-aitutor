"""A room whose file Y-Sweet can't read any more, and a Y-Sweet that can't read any.

A power cut or a full disk leaves the file of one room cut short. Y-Sweet then
answers 500 for that room, whatever it is asked, until somebody deletes the
file. People in it could not hear each other type, ever again, so it goes on
in a new room, which whoever joins it brings the document
(`YSweet._begin_anew`).

A Y-Sweet that is down, starting, or without its disk answers in much the same
way for every room, and will have all of them again. There a new room would be
a mistake (`test_a_service_that_reads_no_room_is_waited_for`).

In either case the file is opened, typed in and saved as always.
"""

from __future__ import annotations

import logging
from collections.abc import Callable

import httpx
import pytest

from conftest import TestSession, TestStudent, TestWorkspace
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs.collaboration import RoomNames, YSweet, ysweet

from .lost_rooms import DONE, _a_session, _opened
from .open_files import Browser, StubbedYSweet, World


class _SweetWorld(World):
    def __init__(self, workspace: TestWorkspace, student: TestStudent) -> None:
        self.stub = StubbedYSweet()
        super().__init__(workspace.id, student.id, self._connect(), self.stub.rooms)

    def _connect(self) -> YSweet:
        return YSweet("ys://127.0.0.1:8080", names=RoomNames(db), transport=httpx.MockTransport(self.stub))

    @property
    def room(self) -> str:
        """The name Y-Sweet knows it by."""
        others = self.service._other_names or {}
        return others.get(str(self.entry), str(self.entry))

    def restart_backend(self) -> None:
        self.service = self._connect()
        super().restart_backend()

    def damage_the_room(self) -> None:
        self.stub.damaged.add(self.room)


@pytest.fixture
async def world(
    test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace, monkeypatch: pytest.MonkeyPatch
) -> _SweetWorld:
    await create_tables_for_models(test_session, *wsfs.TABLES)
    monkeypatch.setattr(ysweet, "_BETWEEN_LOOKS", 0)
    return _SweetWorld(test_workspace, test_student)


@pytest.mark.parametrize("restarted", [False, True])
async def test_a_room_that_can_t_be_read_goes_on_in_a_new_one(
    world: _SweetWorld, restarted: bool, caplog: pytest.LogCaptureFixture
) -> None:
    student, _ = await _a_session(world)
    student.type("# unsaved\n")  # in their browser, and nowhere else
    old, before = world.room, world.on_disk()
    world.damage_the_room()
    if restarted:
        world.restart_backend()

    with caplog.at_level(logging.WARNING):
        teacher = await Browser(world).open()
    assert teacher.text() == DONE
    assert world.room != old
    assert world.rooms[old].get_update() == before, "what can't be read is left as it is"
    assert f"y-sweet can't read what it stored of {old}" in caplog.text

    student.sync()  # their browser is let back in, to the new room
    teacher.sync()
    assert teacher.text() == student.text() == DONE + "# unsaved\n"


async def test_everybody_after_goes_to_the_same_new_room(world: _SweetWorld) -> None:
    _ = await _a_session(world)
    world.damage_the_room()
    first = await Browser(world).open()
    room = world.room
    first.type("# more\n")
    await first.save()

    world.restart_backend()
    # Whatever becomes of the old one: put back by hand, it is behind this one.
    world.stub.damaged.clear()
    assert await _opened(world) == DONE + "# more\n"
    assert world.room == room
    assert (await world.service.token(str(world.entry), user="somebody"))["client_token"]["docId"] == room


async def test_the_new_room_may_be_damaged_too(world: _SweetWorld) -> None:
    _ = await _a_session(world)
    for _ in range(2):
        room = world.room
        world.damage_the_room()
        assert await _opened(world) == DONE
        assert world.room != room


async def test_a_program_writes_a_file_whose_room_can_t_be_read(world: _SweetWorld) -> None:
    student, _ = await _a_session(world)
    world.damage_the_room()
    _ = await world.write(DONE + "# by a program\n")
    await student.join()
    assert student.text() == world.room_text() == DONE + "# by a program\n"


async def test_a_room_nobody_filled_may_be_damaged(world: _SweetWorld) -> None:
    _ = await world.create_file("print(1)\n")
    world.damage_the_room()
    assert await _opened(world) == "print(1)\n"


async def test_what_a_tab_saves_meanwhile_is_in_the_new_room(world: _SweetWorld) -> None:
    student, _ = await _a_session(world)
    student.type("# meanwhile\n")
    world.damage_the_room()
    await student.save()
    assert await _opened(world) == DONE + "# meanwhile\n"
    student.sync()
    assert student.text() == world.room_text() == DONE + "# meanwhile\n"


def _down(world: _SweetWorld) -> None:
    world.stub.is_down = True


def _without_its_store(world: _SweetWorld) -> None:
    world.stub.is_without_its_store = True


@pytest.mark.parametrize("failed", [_down, _without_its_store], ids=["down", "without its store"])
async def test_a_service_that_reads_no_room_is_waited_for(
    world: _SweetWorld, failed: Callable[[_SweetWorld], None]
) -> None:
    student, _ = await _a_session(world)
    room = world.room
    failed(world)
    assert await _opened(world) == DONE
    student.type("# meanwhile\n")
    await student.save()

    world.stub.is_down = world.stub.is_without_its_store = False
    assert await _opened(world) == DONE + "# meanwhile\n"
    student.sync()
    assert student.text() == world.room_text() == DONE + "# meanwhile\n"
    assert world.room == room
    assert await RoomNames(db).read() == {}


async def test_a_room_that_is_read_again_a_moment_later_is_kept(
    world: _SweetWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A store that is slow to come up fails one read and answers the next."""
    _ = await _a_session(world)
    world.damage_the_room()
    looks = 0

    async def pass_the_time(_: float) -> None:
        nonlocal looks
        looks += 1
        if looks == 2:
            world.stub.damaged.clear()

    monkeypatch.setattr(ysweet.asyncio, "sleep", pass_the_time)
    assert await _opened(world) == DONE
    monkeypatch.undo()
    assert world.room == str(world.entry)
    assert await RoomNames(db).read() == {}


async def test_a_room_that_works_is_asked_for_by_its_file_s_id(world: _SweetWorld) -> None:
    _ = await world.create_file("x = 1\n")
    _ = await Browser(world).open()
    assert set(world.rooms) == {str(world.entry)}
    assert world.room_text() == "x = 1\n"
