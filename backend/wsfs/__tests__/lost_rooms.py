"""A collaboration service that is away, or comes back holding less than it had.

Y-Sweet restarted, even politely, comes back with each room as it last wrote
it to its store; one whose store was lost comes back with none; and nothing
says so. The file goes on without it: whoever opens it has everything the file
says, once, whatever their browser kept of the document before, and whatever
the room holds. Whoever joins the room brings it that. And what the room holds
that the file never had is still there to save.

The real backend and database (`open_files.py`), against each service. What
random accidents do together is in `protocol.py`; these are the ones that have
happened, by name.
"""

from __future__ import annotations

import asyncio

import pytest

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]

STARTER = "def f():\n    pass\n"
DONE = "def f():\n    pass\n# first\n# last\n"


async def _a_session(world: World) -> tuple[Browser, bytes]:
    """A student opens a starter file, types and saves, and is done. What the
    service had written to its store part way through is handed back."""
    _ = await world.create_file(STARTER)
    student = await Browser(world).open()
    student.type("# first\n")
    student.sync()
    await student.save()
    on_disk = world.on_disk()
    student.type("# last\n")
    student.sync()
    await student.save()
    return student, on_disk


async def _opened(world: World) -> str:
    """What somebody who opens the file now, on a new machine, is shown."""
    somebody = await Browser(world).open()
    somebody.close()
    return somebody.text()


@pytest.mark.parametrize("lost", ["the room", "all in it", "the end of it"])
@pytest.mark.parametrize("backend", ["runs on", "restarts too"])
async def test_whoever_opens_the_file_has_all_of_it_and_brings_it_to_the_room(world: World, lost: str, backend: str) -> None:
    student, on_disk = await _a_session(world)
    {"the room": world.lose_the_room, "all in it": world.blank_the_room, "the end of it": lambda: world.go_back(on_disk)}[lost]()
    if backend == "restarts too":
        world.restart_backend()

    assert await _opened(world) == DONE
    assert world.room_text() == DONE
    student.sync()  # the student's own browser comes back with all of it
    assert world.room_text() == DONE == student.text()


async def test_whoever_may_only_read_has_all_of_the_file_alone_in_a_room_that_went_back(world: World) -> None:
    """Nobody is there to bring the room up, and they may not."""
    student, on_disk = await _a_session(world)
    for lose in world.ways_to_lose_it(on_disk):
        lose()
        held = world.room_text()
        reader = await Browser(world, writable=False).open()
        assert reader.text() == DONE and world.room_text() == held
        reader.close()

    # And they see what is written from then on, by whoever is not in the room.
    reader = await Browser(world, writable=False).open()
    student.type("# more\n")
    await student.save()
    assert reader.text() == DONE + "# more\n"


async def test_a_file_is_opened_typed_in_and_read_by_others_with_no_service(world: World) -> None:
    _ = await world.create_file(STARTER)
    world.away = True
    ada, bo = await Browser(world).open(), await Browser(world).open()
    ada.type("# Ada's\n", at=0)
    await ada.save()
    assert bo.text() == "# Ada's\n" + STARTER == await _opened(world)
    bo.type("# Bo's\n")
    await bo.save()
    _ = await world.write("# Ada's\n" + STARTER + "# Bo's\n" + "# a program's\n")
    assert ada.text() == bo.text() == await world.text() == "# Ada's\n" + STARTER + "# Bo's\n# a program's\n"
    world.away = False
    await ada.join()
    assert world.room_text() == ada.text()


async def test_a_write_that_comes_by_the_room_and_by_the_stream_is_there_once(world: World) -> None:
    _ = await world.create_file(STARTER)
    ada, bo = await Browser(world).open(), await Browser(world).open()
    world.streams_lag = True
    ada.type("# Ada's\n")
    ada.sync()
    bo.sync()
    await ada.save()
    bo.type("# after it\n")
    await bo.follow()
    ada.sync()
    assert bo.text() == STARTER + "# Ada's\n# after it\n"
    await bo.save()
    assert ada.text() == STARTER + "# Ada's\n"
    await ada.follow()  # which now brings Bo's before the room does
    bo.sync()
    ada.sync()
    assert ada.text() == bo.text() == world.room_text() == await world.text() == STARTER + "# Ada's\n# after it\n"


async def test_a_second_tab_has_what_the_first_never_saved(world: World) -> None:
    """They share the machine's copy, and either saves it."""
    student, _ = await _a_session(world)
    world.away = True
    student.type("# unsaved\n")
    second = await Browser(world, student.disk).open()
    assert second.text() == DONE + "# unsaved\n"
    await second.save()
    assert await world.text() == student.text() == DONE + "# unsaved\n"
    await student.save()
    assert await world.text() == DONE + "# unsaved\n"


async def test_a_lost_room_nobody_typed_in_is_filled_as_it_was(world: World) -> None:
    _ = await world.create_file("starter\n")
    reader = await Browser(world).open()
    world.lose_the_room()
    assert await _opened(world) == "starter\n"
    reader.sync()
    assert world.room_text() == "starter\n"


async def test_a_room_lost_as_soon_as_it_was_typed_in_does_not_say_the_file_twice(world: World) -> None:
    """The first words ever typed into a file, saved, the tab closed, and the
    service crashes having written down nothing of the room."""
    _ = await world.create_file(STARTER)
    student = await Browser(world).open()
    student.type("# first\n")
    await student.save()
    world.lose_the_room()
    assert await _opened(world) == STARTER + "# first\n"
    await student.reconnect()
    assert world.room_text() == STARTER + "# first\n" == student.text()


async def test_a_program_writes_a_file_whose_room_is_lost(world: World) -> None:
    student, _ = await _a_session(world)
    world.lose_the_room()
    _ = await world.write(DONE + "print(f())\n")
    student.sync()
    assert world.room_text() == DONE + "print(f())\n" == await world.text() == student.text()


async def test_a_program_s_write_that_the_service_lost_is_put_back(world: World) -> None:
    student, _ = await _a_session(world)
    on_disk = world.on_disk()
    _ = await world.write("# by a program\n" + DONE)
    student.sync()
    world.go_back(on_disk)
    assert await _opened(world) == "# by a program\n" + DONE
    student.sync()
    assert world.room_text() == "# by a program\n" + DONE


async def test_typing_nobody_saved_is_still_there_and_whoever_opens_the_file_saves_it(world: World) -> None:
    student, _ = await _a_session(world)
    student.type("# not saved\n", at=0)
    student.sync()  # it reached the room, and the tab died
    student.close()

    newcomer = await Browser(world).open()
    assert newcomer.text() == "# not saved\n" + DONE
    await newcomer.save()
    assert await world.text() == "# not saved\n" + DONE


@pytest.mark.parametrize("comes_back", [False, True], ids=["for good", "and comes back"])
async def test_typing_while_the_service_is_away_is_there_next_time_once(world: World, comes_back: bool) -> None:
    """The browser can reach this host and not the service. It saves what it
    types, and is closed. That is there for whoever opens the file next, and
    once when the browser comes back with its own copy."""
    student, _ = await _a_session(world)
    world.away = True
    student.type("# during the outage\n")
    await student.save()
    world.away = False
    if comes_back:
        student.sync()
    for _ in range(2):
        assert await _opened(world) == DONE + "# during the outage\n"
    student.sync()
    assert world.room_text() == DONE + "# during the outage\n"


async def test_two_who_type_through_an_outage_have_both_their_lines_in_the_file(world: World) -> None:
    """Neither has heard of the other's line as each saves."""
    ada, _ = await _a_session(world)
    bo = await Browser(world).open()
    world.away = world.streams_lag = True
    ada.type("# Ada's\n", at=0)
    bo.type("# Bo's\n")
    await ada.save()
    await bo.save()
    assert await world.text() == "# Ada's\n" + DONE + "# Bo's\n"
    world.away = world.streams_lag = False
    for one in (ada, bo):
        await one.reconnect()
        assert one.text() == "# Ada's\n" + DONE + "# Bo's\n"


async def test_both_sides_changed_and_both_are_there(world: World) -> None:
    """The service went back, a program wrote the file, and a browser that was
    offline comes with typing nobody has seen."""
    student, on_disk = await _a_session(world)
    offline = await Browser(world).open()
    offline.close()
    offline.type("# offline\n", at=0)
    world.go_back(on_disk)
    _ = await world.write(DONE + "# program\n")

    await offline.reconnect()
    assert offline.text() == "# offline\n" + DONE + "# program\n"
    student.sync()
    assert world.room_text() == offline.text()


@pytest.mark.parametrize("saved", [True, False])
async def test_text_somebody_deleted_stays_deleted(world: World, saved: bool) -> None:
    """All of it, even: a room whose text was taken out is not a lost one.
    Whether the save of the deletion came or not."""
    student, on_disk = await _a_session(world)
    student.delete(DONE)
    student.sync()
    if saved:
        await student.save()
        world.go_back(on_disk)
    assert await _opened(world) == ""


async def test_a_deletion_alone_is_not_missed(world: World) -> None:
    """Every character of the document is in the room, and one line too many:
    the save came and the room heard nothing."""
    _ = await world.create_file("keep\n# wrong\nkeep too\n")
    ada, bo = await Browser(world).open(), await Browser(world).open()
    world.streams_lag = True
    ada.delete("# wrong\n")
    await ada.save()
    assert world.room_text() == "keep\n# wrong\nkeep too\n"
    bo.type("# Bo\n")
    await bo.save()  # over it, without having seen it
    assert await world.text() == "keep\nkeep too\n# Bo\n"
    await bo.reconnect()
    assert bo.text() == world.room_text() == "keep\nkeep too\n# Bo\n"


@pytest.mark.parametrize("deleted", ["before the program's write", "after it"])
async def test_a_line_deleted_as_a_program_writes_stays_deleted(world: World, deleted: str) -> None:
    """A classmate's program writes the file between a student's save and their
    deletion of what they saved. Taken for a room that went back, the line was
    put in again, in the middle of the next one typed."""
    slip = "# why is this one always zero here\n"
    student, _ = await _a_session(world)
    student.type(slip)
    student.sync()
    await student.save()
    if deleted == "before the program's write":
        student.delete(slip)
        student.sync()
    _ = await world.write("# by a program\n" + DONE + slip)
    if deleted == "after it":
        student.sync()
        student.delete(slip)
    student.type("# count the")
    student.sync()
    student.type(" names\n")
    assert await _opened(world) == "# by a program\n" + DONE + "# count the"
    student.sync()
    await student.save()
    assert world.room_text() == "# by a program\n" + DONE + "# count the names\n" == await world.text()


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("total = price * count - discount\n", "total = count\n"),
        ("return None  # replace with your answer\n", "return answer\n"),
        ("# TODO: explain here why the loop ends\n", "# explain the loop\n"),
    ],
)
@pytest.mark.parametrize("went_back", [False, True], ids=["never arrived", "the service went back"])
async def test_a_line_made_shorter_is_there_and_the_old_one_is_not(
    world: World, old: str, new: str, went_back: bool
) -> None:
    """Shorter, with its letters all in the old line, in that order: looked for
    by its text, it was found there, and nobody put it back."""
    _ = await world.create_file(STARTER + old)
    ada, bo = await Browser(world).open(), await Browser(world).open()
    before = world.on_disk()
    ada.replace(old, new)
    if went_back:
        ada.sync()
    await ada.save()
    if went_back:
        world.go_back(before)
    bo.type("# Bo\n", at=0)
    await bo.save()  # who has not heard of it
    for _ in range(2):
        assert await _opened(world) == "# Bo\n" + STARTER + new
    for one in (ada, bo):
        one.sync()
    assert world.room_text() == "# Bo\n" + STARTER + new == await world.text()


async def test_a_save_sent_late_takes_out_nobody_s_lines(world: World) -> None:
    """Ada types and loses her connection. Bo adds two lines and deletes one,
    and saves. Hers then lands, made from a file without any of that."""
    _ = await world.create_file("one\ntwo\nthree\n")
    ada, bo = await Browser(world).open(), await Browser(world).open()
    ada.type("Ada's\n")
    ada.capture()
    for number in (1, 2):
        bo.type(f"Bo's {number}\n", at=0)
        await bo.save()
    bo.delete("two\n")
    await bo.save()
    world.restart_backend()
    await ada.save()
    assert await world.text() == "Bo's 2\nBo's 1\none\nthree\nAda's\n"


async def test_everybody_who_opens_the_file_at_once_finds_it_there_once(world: World) -> None:
    _ = await world.create_file(STARTER)
    openings = [Browser(world).open() for _ in range(6)]
    for opened in await asyncio.gather(*openings):
        assert opened.text() == STARTER
    assert world.room_text() == STARTER
