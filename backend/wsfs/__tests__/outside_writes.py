"""A program, the tutor or a restored version writes a file that people are
typing in (`service._apply_write`), and everybody who has it open hears of it.

What they wrote is a version at once, as they wrote it, whether the documents'
host is there or not. The host makes the same change in the document
(`documents.wait_for_merge`, `POST /internal/merge`), where what others typed
meanwhile stays, whole; what the document says then is a version that is
nobody's, once nobody types. Until the host has done that, nobody's save is what
the file says.
"""

from __future__ import annotations

import asyncio
import random
import time
from collections.abc import Sequence
from uuid import UUID

import pytest
from sqlmodel import col, select

from conftest import TestSession
from database.models.workspace import Workspace
from database.root import db
from wsfs import main, service
from wsfs.contract import (
    Acknowledgment,
    Execute,
    InitializeRequest,
    Refusal,
    Rejection,
    Snapshot,
    SubmittedRequest,
    TextBody,
    SeenEntry,
    Write,
)
from wsfs.main import initialize_within, open_document
from wsfs.merge import Change, merge
from wsfs.minted import mint
from wsfs.models import DocumentUpdate, FileDocument, Origin, TextContent, Waiting

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]
from .saves import _write_bytes  # pyright: ignore[reportPrivateUsage]


async def _names(world: World) -> set[str]:
    async with db.session() as session:
        return {node.name for node in await world.backend.schema.tree.nodes(session, world.workspace)}


async def _name(world: World) -> str:
    [name] = await _names(world)
    return name


async def test_a_write_reaches_everybody_who_has_the_file_open(world: World) -> None:
    """Whether or not they can write, or be in the room."""
    _ = await world.create_file("print(1)\n")
    student, reader = await Browser(world).open(), await Browser(world, writable=False).open()
    alone = await Browser(world).open()
    alone.leave()
    _ = await world.write("print(1)\nprint(2)\n")
    assert student.text() == reader.text() == alone.text() == "print(1)\nprint(2)\n"
    assert await world.room_text() == "print(1)\nprint(2)\n"


async def _waiting(world: World) -> list[Waiting]:
    """What waits for the host to make it of the file's document, oldest first."""
    async with db.session() as session:
        rows = await session.exec(
            select(DocumentUpdate.kind).where(col(DocumentUpdate.entry_id) == world.entry).order_by(col(DocumentUpdate.id))
        )
        return [Waiting(kind) for kind in rows]


async def _whose(world: World) -> list[tuple[UUID | None, Origin | None]]:
    async with db.session() as session:
        rows = await session.exec(
            select(TextContent).where(col(TextContent.entry_id) == world.entry).order_by(col(TextContent.position))
        )
        return [(row.user_id, row.origin) for row in rows]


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
    # The writer's is the writer's. The two put together were on nobody's screen.
    assert await _whose(world) == [(world.user, Origin.WRITE), (world.user, Origin.WRITE), (None, Origin.MERGE)]
    assert await _waiting(world) == []
    student.sync()
    assert student.text() == both == await world.room_text()
    await world.rest()
    await student.save()
    assert await world.text() == both
    assert len(await world.versions()) == 4, "the student's screen, which says the same"


async def test_a_write_is_made_once_though_the_host_is_killed_before_anybody_got_it(world: World) -> None:
    """It stored the document with the write in it, and died. Whoever loads the
    document next has the write, and is not given it again."""
    _ = await world.create_file("a = 1\nb = 2\n")
    student = await Browser(world).open()
    student.type("typed = 3\n")
    student.sync()
    world.host.dies_before_showing = True
    written = await world.write("a = 1\nb = 20\nc = 30\n")
    assert world.host.rooms == {} and not world.host.dies_before_showing, "it was killed"
    assert await world.text() == "a = 1\nb = 20\nc = 30\n" and await _waiting(world) == []
    # The student's page lost the host, and has what is stored: the write, once.
    assert student.text() == "a = 1\nb = 20\nc = 30\ntyped = 3\n" and not student.is_live

    await student.reconnect()
    assert student.text() == "a = 1\nb = 20\nc = 30\ntyped = 3\n" == await world.room_text()
    await world.rest()
    assert await world.text() == "a = 1\nb = 20\nc = 30\ntyped = 3\n"
    assert (await world.versions())[1] == (written, "a = 1\nb = 20\nc = 30\n")


async def test_a_write_whose_storing_never_arrived_is_made_by_the_next_host(world: World) -> None:
    """Killed before the PUT: nobody has its characters, and the row waits."""
    _ = await world.create_file("a = 1\nb = 2\n")
    student = await Browser(world).open()
    world.host.merges = False
    _ = await world.write("a = 1\nb = 20\n")
    assert await _waiting(world) == [Waiting.WRITE] and student.text() == "a = 1\nb = 2\n"
    world.host.restart()
    world.host.merges = True
    await student.reconnect()
    assert student.text() == "a = 1\nb = 20\n" == await world.room_text() and await _waiting(world) == []


async def test_what_was_saved_and_the_host_has_not_come_for_is_in_it_too(world: World) -> None:
    _ = await world.create_file("a = 1\nb = 2\n")
    student = await Browser(world).open()
    student.leave()
    world.host.acts = False
    student.type("typed = 3\n")
    await student.save()
    said = await world.text()
    _ = await world.write(said.replace("b = 2", "b = 20"))
    assert await _waiting(world) == [Waiting.UPDATE, Waiting.WRITE]
    await world.host.settle(await world.room())
    assert await world.text() == "a = 1\nb = 20\ntyped = 3\n" == await world.room_text()
    async with db.session() as session:
        row = await session.get(FileDocument, world.entry)
        assert row is not None and row.state is not None and row.revision > 0, "it is stored with the write"
    # What the host stores by itself after that says the same.
    before = await world.versions()
    await world.rest()
    assert await world.versions() == before and await _waiting(world) == []


async def test_a_write_with_nobody_typing_is_one_version(world: World) -> None:
    _ = await world.create_file("print(1)\n")
    _ = await Browser(world).open()
    _ = await world.write("print(2)\n")
    await world.rest()
    assert [text for _, text in await world.versions()] == ["print(1)\n", "print(2)\n"]


async def test_a_program_s_line_ends_stay_out_of_the_document(world: World) -> None:
    """Python's `csv` ends its rows with "\\r\\n", and an editor counts one
    character there. The version it wrote is as it wrote it, and the one the
    file is at has line feeds."""
    _ = await world.create_file("x,y\n1,2\n")
    student = await Browser(world).open()
    student.type("typed\n")
    student.sync()
    _ = await world.write("x,y\r\n1,2\r\n3,4\r\n")
    student.sync()
    assert await world.text() == student.text() == await world.room_text()
    assert sorted(student.text().split("\n")) == ["", "1,2", "3,4", "typed", "x,y"]
    assert (await world.versions())[1][1] == "x,y\r\n1,2\r\n3,4\r\n"


async def test_a_program_s_line_ends_alone_make_no_second_version(world: World) -> None:
    """The document has line feeds, and says nothing that the file doesn't."""
    _ = await world.create_file("x,y\n1,2\n")
    student = await Browser(world).open()
    written = await world.write("x,y\r\n1,2\r\n3,4\r\n")
    student.sync()
    await world.rest()
    await world.rest()
    assert student.text() == "x,y\n1,2\n3,4\n" == await world.room_text()
    assert await world.read() == (written, "x,y\r\n1,2\r\n3,4\r\n") and len(await world.versions()) == 2


async def test_a_file_from_windows_has_line_feeds_once_it_is_written(world: World) -> None:
    _ = await world.create_file("a\r\nb\r\n\r\nc")
    student = await Browser(world).open()
    assert student.text() == "a\nb\n\nc"
    student.type("typed\n", at=len("a\n"))
    _ = await world.write("a\r\nb\r\n\r\nc\r\nd\r\n")
    student.sync()
    await world.rest()
    assert await world.text() == student.text() == await world.room_text() == "a\ntyped\nb\n\nc\nd\n"


async def test_edits_are_placed_where_yjs_counts_them(world: World) -> None:
    """In UTF-16 units: an emoji is two, and to Python one."""
    _ = await world.create_file("🙂🙂 a\né𝔘 b\nc\n")
    student = await Browser(world).open()
    student.type("🙂 typed\n", at=0)
    student.sync()
    _ = await world.write("🙂🙂 A\né𝔘 B🙂\nc\n")
    assert await world.text() == "🙂 typed\n🙂🙂 A\né𝔘 B🙂\nc\n" == await world.room_text()


async def test_a_program_that_writes_twice_in_a_row_writes_over_what_it_wrote(world: World) -> None:
    """Nobody typed: its own version is still what the file says."""
    _ = await world.create_file("# by hand\n")
    student = await Browser(world).open()
    first = await world.write("# by hand\nstep 1\n")
    _ = await world.write("# by hand\nstep 1\nstep 2\n", over=first)
    student.sync()
    assert await world.text() == "# by hand\nstep 1\nstep 2\n" == student.text()


async def test_a_write_over_what_people_have_typed_in_since_is_out_of_date(world: World) -> None:
    """What the file says by then has their typing in it, which the writer has
    not seen. Its text is kept, as any that is refused."""
    _ = await world.create_file("# by hand\n")
    student = await Browser(world).open()
    student.type("# typing\n", at=0)
    student.sync()
    first = await world.write("# by hand\nstep 1\n")
    assert await world.text() == "# typing\n# by hand\nstep 1\n"
    late = Write(transaction=mint(), id=world.entry, content_version=first, content=TextBody(content="step 2\n"))
    answer = await world.submit(late)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ALREADY_WRITTEN
    assert await world.text() == "# typing\n# by hand\nstep 1\n"
    assert await world.beside() == [(Refusal.ALREADY_WRITTEN, "step 2\n")]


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


async def test_what_is_typed_while_a_change_is_worked_out_is_in_nobody_s_way(world: World) -> None:
    """Between what the host said the document says and the change being
    there for everybody."""
    _ = await world.create_file("one\ntwo\n")
    student = await Browser(world).open()

    def typed() -> None:
        student.type("typed\n", at=0)
        student.sync()

    world.host.meanwhile = typed
    _ = await world.write("one\nTWO\n")
    student.sync()
    assert await world.text() == "typed\none\nTWO\n" == student.text()


# -- until the host has made the write of the document --


async def test_nobody_s_save_is_what_the_file_says_while_a_write_waits(world: World) -> None:
    """A page heard of the write, and its document has not got it. What it
    saves would put the old text back."""
    _ = await world.create_file("volume = 1\n")
    student = await Browser(world).open()
    world.host.merges = False
    written = await world.write("volume = 11\n")
    await student.follow()
    assert student.since == written and student.text() == "volume = 1\n", "it has heard, and has not got it"
    student.type("# mine\n")
    student.sync()
    await student.save()
    assert await world.read() == (written, "volume = 11\n")
    assert await world.beside() == [(Refusal.NOT_SEEN, "volume = 1\n# mine\n")]
    assert await _waiting(world) == [Waiting.WRITE], "what was typed is the host's by now, and the write still waits"
    await world.check_what_was_sent()

    world.host.merges = True
    await world.rest()
    student.sync()
    assert await world.text() == "volume = 11\n# mine\n" == student.text() and await _waiting(world) == []
    assert (await _whose(world))[-1] == (None, Origin.MERGE)
    # And from then on a save is judged as always.
    student.type("# more\n")
    await student.save()
    assert await world.text() == "volume = 11\n# mine\n# more\n" and len(await world.beside()) == 1


async def test_what_browsers_brought_after_a_write_does_not_let_it_go(world: World) -> None:
    """The host has come as far as the update, whose id is the higher. The write
    is not in what it stores."""
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    world.host.merges = False
    _ = await world.write("one\ntwo\n")
    student.type("typed\n", at=0)
    student.leave()
    world.host.acts = False
    await student.save()
    assert await _waiting(world) == [Waiting.WRITE, Waiting.UPDATE]

    room = await world.room()
    assert await world.host.store(room, quiet=True) == 200
    assert world.host.rooms[room].absorbed is not None, "it has the update"
    assert await _waiting(world) == [Waiting.WRITE]
    assert await world.text() == "one\ntwo\n", "and nothing it says is a version while the write waits"
    # Nor by a number that names it as something browsers brought.
    async with db.session() as session:
        [write] = (await session.exec(select(DocumentUpdate.id).where(col(DocumentUpdate.entry_id) == world.entry))).all()
    path, says = world.host.say(room, quiet=True)
    assert (await world.host.ask("PUT", path, json=says | {"absorbed": 2**40})).status_code == 200
    assert await _waiting(world) == [Waiting.WRITE] and await world.text() == "one\ntwo\n"
    # A stale store that names it lets nothing go either.
    stale = says | {"revision": 1, "wrote": write}
    assert (await world.host.ask("PUT", path, json=stale)).status_code == 200
    assert await _waiting(world) == [Waiting.WRITE]

    world.host.merges = world.host.acts = True
    await world.rest()
    assert await world.text() == "typed\none\ntwo\n" == await world.room_text() and await _waiting(world) == []


async def test_bytes_written_over_a_write_that_waits_end_the_document_and_what_waited(world: World) -> None:
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    world.host.merges = False
    _ = await world.write("one\ntwo\n")
    room = await world.room()
    path, says = world.host.say(room, quiet=False)
    async with db.session() as session:
        [write] = (await session.exec(select(DocumentUpdate.id).where(col(DocumentUpdate.entry_id) == world.entry))).all()
    await _write_bytes(world)
    assert await _waiting(world) == [] and await world.find_document() is None
    # The host, which was working on it, is told that the document is over.
    assert (await world.host.ask("PUT", path, json=says | {"wrote": write})).status_code in (404, 409)
    world.host.merges = True
    await world.host.sweep()
    assert await _waiting(world) == []
    assert student.text() == "one\n" and world.host.rooms == {}


async def test_a_browser_that_opens_without_the_host_is_told_how_far_its_document_goes(world: World) -> None:
    """Not as far as what was written over the file, which only the host makes
    of a document."""
    first = await world.create_file("one\n")
    student = await Browser(world).open()
    student.type("typed\n")
    student.leave()
    await student.save()
    saved = await world.content_version()
    world.host.is_away = True
    _ = await world.write("one\ntyped\ntwo\n")
    again = await world.write("one\ntyped\ntwo\nthree\n")

    opened = await open_document(world.workspace, world.entry, world.user, world.backend)
    assert (opened.document, opened.version) == (first, saved)
    late = await Browser(world).open()
    assert late.text() == "one\ntyped\n" and late.since == saved
    late.type("late\n")
    await late.save()
    assert await world.read() == (again, "one\ntyped\ntwo\nthree\n")
    assert [text for _, text in await world.beside()] == ["one\ntyped\nlate\n"]

    world.host.is_away = False
    await world.host.settle(await world.room())
    await world.tell()
    await late.join()
    assert sorted((await world.text()).splitlines()) == ["late", "one", "three", "two", "typed"]
    assert late.text() == await world.text() == await world.room_text()
    assert (await open_document(world.workspace, world.entry, world.user, world.backend)).version == (
        await world.content_version()
    )


# -- the host is away --


async def test_without_the_host_a_file_people_type_in_is_written_all_the_same(world: World) -> None:
    """The tutor is told that it was written, the file says it, what people
    save meanwhile is kept beside it to the letter, and all of it is in the
    file once the host is back."""
    _ = await world.create_file("one\n")
    name = await _name(world)
    student = await Browser(world).open()
    student.type("typed\n")
    student.sync()
    world.host.is_away = True
    placed = await main.revise(
        workspace=world.workspace, path=name, edit=lambda now: f"{now}two\n", user=world.user, origin=Origin.TUTOR
    )
    assert placed.refused_paths == [] and await world.text() == "one\ntwo\n"
    assert (await _whose(world))[-1] == (world.user, Origin.TUTOR)
    await world.tell()
    student.type("more\n")
    await student.save()
    await student.save()
    assert await world.text() == "one\ntwo\n"
    assert await world.beside() == [(Refusal.NOT_SEEN, "one\ntyped\nmore\n")]
    again = await main.revise(
        workspace=world.workspace, path=name, edit=lambda now: f"{now}three\n", user=world.user, origin=Origin.TUTOR
    )
    assert again.refused_paths == [] and await world.text() == "one\ntwo\nthree\n"
    await world.check_what_was_sent()

    world.host.is_away = False
    await world.host.settle(await world.room())
    await world.tell()
    await student.join()
    assert sorted((await world.text()).splitlines()) == ["more", "one", "three", "two", "typed"]
    assert student.text() == await world.text() == await world.room_text()
    assert await _waiting(world) == [] and (await _whose(world))[-1] == (None, Origin.MERGE)
    await world.check_what_was_sent()


async def test_an_outbox_with_such_a_write_is_all_done_without_the_host(world: World) -> None:
    """The write, and all that goes on from it."""
    first = await world.create_file("one\n")
    document, opened = world.entry, await Browser(world).open()
    elsewhere = await world.create_file("other\n")
    world.host.is_away = True

    def write(entry: UUID, over: UUID, text: str) -> Write:
        return Write(transaction=mint(), id=entry, content_version=over, content=TextBody(content=text))

    def look(entry: UUID, created: UUID, version: UUID) -> Snapshot:
        named = SeenEntry(
            id=entry, name_version=created, parent_version=created, deleted_version=created, content_version=version
        )
        return Snapshot(transaction=mint(), id=entry, entries=[named])

    waits = write(document, first, "two\n")
    then = write(document, waits.transaction, "three\n")
    seen, sound = look(document, first, waits.transaction), write(world.entry, elsewhere, "other, changed\n")
    ran = Execute(transaction=mint(), id=document, snapshot=seen.transaction, outputs=[], ok=True)
    seen_too = look(world.entry, elsewhere, sound.transaction)
    outbox: list[SubmittedRequest] = [waits, then, seen, ran, sound, seen_too]

    async def initialize(outbox: Sequence[SubmittedRequest]) -> tuple[list[UUID], list[UUID]]:
        async with world.backend.registry.visit(world.workspace) as controller:
            answer = await controller.submit(
                lambda: initialize_within(world.backend, controller, world.user, InitializeRequest(outbox=list(outbox)))
            )
        return answer.applied_transactions, [one.transaction for one in answer.rejected_transactions]

    assert await initialize(outbox) == ([one.transaction for one in outbox], [])
    world.entry = document
    assert await world.text() == "three\n" and await _waiting(world) == [Waiting.WRITE, Waiting.WRITE]
    world.host.is_away = False
    assert await initialize(outbox) == ([one.transaction for one in outbox], [])
    await world.host.settle(await world.room())
    await world.tell()
    await opened.join()
    assert opened.text() == "three\n" and await _waiting(world) == []


async def test_files_placed_together_are_placed_together_whether_people_have_them_open_or_not(world: World) -> None:
    """One of them is open, and the host is away."""
    _ = await world.create_file("one\n")
    name = await _name(world)
    student = await Browser(world).open()
    student.type("typed\n", at=0)
    student.sync()
    files = {"a.txt": "new\n", name: "one\ntwo\n"}
    world.host.is_away = True
    placed = await main.place(workspace=world.workspace, files=files, user=world.user, origin=Origin.TUTOR)
    assert placed.refused_paths == [] and await _names(world) == {name, "a.txt"}
    assert await world.text() == "one\ntwo\n"

    world.host.is_away = False
    await world.host.settle(await world.room())
    await world.tell()
    await student.join()
    assert await world.text() == "typed\none\ntwo\n" == student.text()
    # Every file of them says who placed it, and the one put together with the typing nobody.
    async with db.session() as session:
        rows = (await session.exec(select(TextContent).order_by(col(TextContent.position)))).all()
    assert [(row.user_id, row.origin) for row in rows][:1] == [(world.user, Origin.WRITE)]
    assert sorted((str(row.user_id), row.origin.value) for row in rows[1:] if row.origin) == sorted(
        [(str(world.user), "tutor"), (str(world.user), "tutor"), ("None", "merge")]
    )


async def test_a_copy_of_a_workspace_has_documents_of_its_own(world: World, test_session: TestSession) -> None:
    """Begun at its own versions, from what the files say. The host isn't asked."""
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    student.type("typed\n")
    await student.save()
    source, student_document = world.entry, student.document
    copy = await Workspace(
        kind="tutor", name="a copy", for_workspace_id=world.workspace, user_id=world.user
    ).create(test_session)
    world.host.is_away = True
    _ = await main.clone(source=world.workspace, target=copy.id, user=world.user)
    world.host.is_away = False
    async with db.session() as session:
        [node] = await world.backend.schema.tree.nodes(session, copy.id)
        assert node.metadata.document is None
    there = World(copy.id, world.user)
    there.entry = node.id
    assert node.id != source
    opened = await Browser(there).open()
    opened.type("in the copy\n")
    await opened.save()
    assert await there.text() == "one\ntyped\nin the copy\n" == await there.room_text()
    assert await world.text() == "one\ntyped\n" == await world.room_text()
    assert await there.document() != student_document == await world.document()


async def test_a_file_nobody_opened_is_just_text(world: World) -> None:
    """No document, no room, and no question to the host."""
    first = await world.create_file("one\n")
    world.host.is_away = True
    second = Write(transaction=mint(), id=world.entry, content_version=first, content=TextBody(content="two\n"))
    assert isinstance(await world.submit(second), Acknowledgment)
    assert world.host.rooms == {}
    world.host.is_away = False
    assert (await Browser(world).open()).text() == "two\n"


async def test_everybody_else_is_answered_while_a_change_is_worked_out(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    chance = random.Random(3)
    before = " ".join(str(chance.random()) for _ in range(4_000))
    _ = await world.create_file(before)
    student = await Browser(world).open()
    student.type("typed ", at=0)
    student.sync()
    monkeypatch.setattr(service, "MOST_EDITS", 100)  # pycrdt is slower than Yjs
    slowest, last = 0.0, time.monotonic()

    def slowly(live: str, change: Change) -> object:
        time.sleep(0.5)  # in a thread, this lets the event loop run
        return merge(live, change)

    monkeypatch.setattr(service, "merge", slowly)
    writing = asyncio.create_task(world.write(before[::-1]))
    while not writing.done():
        await asyncio.sleep(0.005)
        slowest, last = max(slowest, time.monotonic() - last), time.monotonic()
    _ = await writing
    assert slowest < 0.45
