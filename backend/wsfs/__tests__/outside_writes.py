"""A program, the tutor or a restored version writes a file that people are
typing in (`service._apply_write`), and everybody who has it open hears of it.

What they wrote is a version as they wrote it. What others had typed meanwhile
stays, whole, and is a second version straight after where the two differ.
"""

from __future__ import annotations

import asyncio
import random
import time
from dataclasses import replace

import pytest

from conftest import TestSession, TestStudent, TestWorkspace
from wsfs import main, service, stream
from wsfs.contract import Acknowledgment, BinaryBody, Refusal, Rejection, TextBody, Write
from wsfs.merge import Change, merge
from wsfs.minted import mint

from .open_files import Browser, World, make_world, world  # noqa: F401  # pyright: ignore[reportUnusedImport]


@pytest.fixture
async def here(test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace) -> World:
    """One service will do where what is checked is the file."""
    return await make_world(test_session, test_student, test_workspace, "none")


async def test_a_write_reaches_everybody_who_has_the_file_open(world: World) -> None:
    """Whether or not they can write, or be in the room."""
    _ = await world.create_file("print(1)\n")
    student, reader = await Browser(world).open(), await Browser(world, writable=False).open()
    world.away = True
    alone = await Browser(world).open()
    world.away = False
    _ = await world.write("print(1)\nprint(2)\n")
    assert student.text() == reader.text() == alone.text() == "print(1)\nprint(2)\n"
    student.sync()
    assert world.room_text() == "print(1)\nprint(2)\n"


async def test_a_long_write_is_asked_for_by_those_who_have_the_file_open(
    here: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The stream goes to everybody in the workspace, so it only says that there was one."""
    monkeypatch.setattr(stream, "MOST_UPDATE", 200)
    _ = await here.create_file("print(1)\n")
    student = await Browser(here).open()
    here.streams_lag = True
    _ = await here.write("print(1)\n" * 100)
    assert [event.update for event in student.told] == [None]
    student.type("# typed\n", at=0)
    await student.follow()
    assert student.text() == "# typed\n" + "print(1)\n" * 100
    await student.save()
    assert await here.text() == student.text()


async def test_what_the_writer_wrote_and_what_others_typed_are_two_versions(world: World) -> None:
    first = await world.create_file("a = 1\nb = 2\n")
    student = await Browser(world).open()
    student.type("typed = 3\n")
    student.sync()  # in the room, and not saved
    written = await world.write("a = 1\nb = 20\n")

    both = "a = 1\nb = 20\ntyped = 3\n"
    versions = await world.versions()
    assert [text for _, text in versions] == ["a = 1\nb = 2\n", "a = 1\nb = 20\n", both]
    assert [version for version, _ in versions][:2] == [first, written]
    student.sync()
    assert student.text() == both == world.room_text()
    await student.save()
    assert await world.text() == both


async def test_a_write_with_nobody_typing_is_one_version(here: World) -> None:
    _ = await here.create_file("print(1)\n")
    _ = await Browser(here).open()
    _ = await here.write("print(2)\n")
    assert [text for _, text in await here.versions()] == ["print(1)\n", "print(2)\n"]


async def test_a_program_s_line_ends_stay_out_of_the_document(here: World) -> None:
    """Python's `csv` ends its rows with "\\r\\n", and an editor counts one
    character there. The version it wrote is as it wrote it, and the one the
    file is at has line feeds."""
    _ = await here.create_file("x,y\n1,2\n")
    student = await Browser(here).open()
    student.type("typed\n")
    student.sync()
    _ = await here.write("x,y\r\n1,2\r\n3,4\r\n")
    student.sync()
    assert await here.text() == student.text() == here.room_text()
    assert sorted(student.text().split("\n")) == ["", "1,2", "3,4", "typed", "x,y"]
    assert (await here.versions())[1][1] == "x,y\r\n1,2\r\n3,4\r\n"


async def test_a_file_from_windows_has_line_feeds_once_it_is_written(here: World) -> None:
    """And its document has them from the start, so nobody's editor has fewer
    characters than the text it is on. Only looking at it changes no file."""
    _ = await here.create_file("a\r\nb\r\n\r\nc")
    student = await Browser(here).open()
    assert student.text() == "a\nb\n\nc"
    assert await here.text() == "a\r\nb\r\n\r\nc"
    student.type("typed\n", at=len("a\n"))
    _ = await here.write("a\r\nb\r\n\r\nc\r\nd\r\n")
    await student.save()
    student.sync()
    assert await here.text() == student.text() == here.room_text() == "a\ntyped\nb\n\nc\nd\n"


async def test_a_program_that_writes_twice_in_a_row_is_not_out_of_date_at_the_second(here: World) -> None:
    """The second was made from the first, which is not what the file says any
    more: what somebody had typed is in it too, and stays."""
    _ = await here.create_file("# by hand\n")
    student = await Browser(here).open()
    student.type("# typing\n", at=0)
    student.sync()
    first = await here.write("# by hand\nstep 1\n")
    second = await here.write("# by hand\nstep 1\nstep 2\n", over=first)
    assert await here.text() == "# typing\n# by hand\nstep 1\nstep 2\n"

    # It is once somebody has saved since: that text it has not seen.
    student.sync()
    student.type("# more\n")
    await student.save()
    late = Write(transaction=mint(), id=here.entry, content_version=second, content=TextBody(content="step 3\n"))
    answer = await here.submit(late)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ALREADY_WRITTEN


async def test_a_line_being_typed_that_a_program_replaces_stays_whole(world: World) -> None:
    """Half of it is saved, and the other half only in the room."""
    _ = await world.create_file("def f():\n    pass\n")
    student = await Browser(world).open()
    student.replace("pass", "return ma")
    student.sync()
    await student.save()
    student.type("x(values)", at=len("def f():\n    return ma"))
    student.sync()
    _ = await world.write("def f():\n    return 0\n")
    student.sync()
    assert "    return max(values)\n" in student.text()
    assert "    return 0\n" in student.text()


async def test_a_write_waits_for_no_service(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    """One that is away, or that hangs. What was typed is its author's to save."""
    monkeypatch.setattr(main, "SOON", 0.05)
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    student.type("typed\n")
    student.sync()
    document = world.service.document

    async def hangs(room: str) -> bytes:
        await asyncio.sleep(3600)
        return b""

    world.service.document = hangs
    started = time.monotonic()
    _ = await world.write("one\ntwo\n")
    assert time.monotonic() - started < 2
    world.away = True
    _ = await world.write("one\ntwo\nthree\n")
    assert await world.text() == "one\ntwo\nthree\n"
    world.away, world.service.document = False, document

    world.restart_backend()
    await student.reconnect()
    await student.save()
    assert sorted((await world.text()).splitlines()) == ["one", "three", "two", "typed"]
    assert student.text() == await world.text()


async def test_a_file_nobody_opened_is_just_text(here: World) -> None:
    """No document, no room, and no question to the service."""
    first = await here.create_file("one\n")
    here.away = True
    second = Write(transaction=mint(), id=here.entry, content_version=first, content=TextBody(content="two\n"))
    assert isinstance(await here.submit(second), Acknowledgment)
    assert here.rooms == {}
    here.away = False
    assert (await Browser(here).open()).text() == "two\n"


async def test_a_file_that_is_no_text_any_more_has_no_document_to_open(here: World) -> None:
    _ = await here.create_file("one\n")
    student = await Browser(here).open()
    student.close()
    student.type("typed\n")
    digest = "0" * 64
    bytes_over_it = Write(
        transaction=mint(),
        id=here.entry,
        content_version=(await here.read())[0],
        content=BinaryBody(hash=digest, size=3, mime="image/png"),
    )
    held = here.backend.blobs
    here.backend = replace(here.backend, blobs=_HoldsAll(held))
    assert isinstance(await here.submit(bytes_over_it), Acknowledgment)

    assert await main.read_document(here.backend, here.workspace, here.entry) is None
    student.capture()
    answer = await here.submit(student.disk.queue[0])
    assert isinstance(answer, Rejection) and answer.reason == Refusal.NOT_TEXT
    assert await here.refused() == [(Refusal.NOT_TEXT, "one\ntyped\n")]

    # Text again: the same document goes on.
    _ = await here.write("one\nback\n")
    await student.reconnect()
    await student.save()
    assert await here.text() == student.text()
    assert sorted(student.text().splitlines()) == ["back", "one", "typed"]


class _HoldsAll:
    def __init__(self, blobs: object) -> None:
        self._blobs = blobs

    async def holds(self, digest: str) -> bool:
        return True

    def __getattr__(self, name: str) -> object:
        return getattr(self._blobs, name)


async def test_everybody_else_is_answered_while_a_change_is_worked_out(
    here: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A long file, and a change all over it: tens of thousands of edits, which a
    document takes as few (`merge.join_nearest`)."""
    chance = random.Random(3)
    before = " ".join(str(chance.random()) for _ in range(4_000))
    _ = await here.create_file(before)
    student = await Browser(here).open()
    student.type("typed ", at=0)
    student.sync()
    slowest, last = 0.0, time.monotonic()

    def slowly(live: str, change: Change) -> object:
        time.sleep(0.5)  # in a thread, this lets the event loop run
        return merge(live, change)

    monkeypatch.setattr(service, "merge", slowly)
    writing = asyncio.create_task(here.write(before[::-1]))
    while not writing.done():
        await asyncio.sleep(0.005)
        slowest, last = max(slowest, time.monotonic() - last), time.monotonic()
    _ = await writing
    assert slowest < 0.45
