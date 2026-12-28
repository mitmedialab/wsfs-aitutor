"""A program, the tutor or a restored version writes a file that people are
typing in (`service._apply_write`), and everybody who has it open hears of it.

What they wrote is a version as they wrote it. What others had typed meanwhile
stays, whole, and is a second version straight after where the two differ.
"""

from __future__ import annotations

import asyncio
import random
import time
from collections.abc import Sequence
from typing import Any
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
from wsfs.host import HostAway
from wsfs.main import initialize_within
from wsfs.merge import Change, merge
from wsfs.minted import mint
from wsfs.models import FileDocument, Origin, TextContent

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]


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
    async with db.session() as session:
        rows = [await session.get_one(TextContent, version) for version, _ in versions]
    assert [(row.user_id, row.origin) for row in rows] == [
        (world.user, Origin.WRITE), (world.user, Origin.WRITE), (None, Origin.MERGE)
    ]
    assert rows[2].merges == written
    student.sync()
    assert student.text() == both == await world.room_text()
    await world.rest()
    await student.save()
    assert await world.text() == both


async def test_what_was_saved_and_the_host_has_not_come_for_is_in_it_too(world: World) -> None:
    _ = await world.create_file("a = 1\nb = 2\n")
    student = await Browser(world).open()
    student.leave()
    world.host.acts = False
    student.type("typed = 3\n")
    await student.save()
    said = await world.text()
    _ = await world.write(said.replace("b = 2", "b = 20"))
    assert await world.text() == "a = 1\nb = 20\ntyped = 3\n" == await world.room_text()
    async with db.session() as session:
        row = await session.get(FileDocument, world.entry)
        assert row is not None and row.state is not None and row.revision > 0, "it is stored with the write"
    # What the host stores by itself after that says the same.
    before = await world.versions()
    await world.rest()
    assert await world.versions() == before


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


async def test_a_program_that_writes_twice_in_a_row_is_not_out_of_date_at_the_second(world: World) -> None:
    """The second was made from the first, which is not what the file says any
    more: what somebody had typed is in it too, and stays."""
    _ = await world.create_file("# by hand\n")
    student = await Browser(world).open()
    student.type("# typing\n", at=0)
    student.sync()
    first = await world.write("# by hand\nstep 1\n")
    second = await world.write("# by hand\nstep 1\nstep 2\n", over=first)
    assert await world.text() == "# typing\n# by hand\nstep 1\nstep 2\n"

    # It is once somebody has saved since: that text it has not seen.
    student.sync()
    student.type("# more\n")
    await student.save()
    late = Write(transaction=mint(), id=world.entry, content_version=second, content=TextBody(content="step 3\n"))
    answer = await world.submit(late)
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


async def test_what_is_typed_while_a_change_is_worked_out_is_in_nobody_s_way(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Between what the host said the document says and the change being made."""
    _ = await world.create_file("one\ntwo\n")
    student = await Browser(world).open()
    edit = world.host.edit

    async def typed_first(room: str, *asked: Any) -> Any:
        student.type("typed\n", at=0)
        student.sync()
        return await edit(room, *asked)

    monkeypatch.setattr(world.host, "edit", typed_first)
    _ = await world.write("one\nTWO\n")
    assert await world.text() == "typed\none\nTWO\n" == student.text()


# -- the host is away --


async def test_without_the_host_a_file_people_type_in_is_not_written_and_nothing_is_lost(world: World) -> None:
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    student.type("typed\n")
    student.sync()
    before = await world.versions()
    write = Write(
        transaction=mint(), id=world.entry, content_version=before[-1][0], content=TextBody(content="one\ntwo\n")
    )
    world.host.is_away = True
    with pytest.raises(HostAway):
        _ = await world.submit(write)
    assert await world.versions() == before and await world.beside() == []
    world.host.is_away = False
    assert isinstance(await world.submit(write), Acknowledgment)
    assert sorted((await world.text()).splitlines()) == ["one", "two", "typed"]


async def test_a_change_the_host_made_and_the_backend_did_not_is_there_once(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The commit failed, or the host's answer was lost. The document has the
    change by then, and the same write comes again."""
    first = await world.create_file("one\nthree\n")
    student = await Browser(world).open()
    write = Write(transaction=mint(), id=world.entry, content_version=first, content=TextBody(content="one\ntwo\nthree\n"))
    edit = world.host.edit

    async def no_answer(*asked: Any) -> Any:
        _ = await edit(*asked)
        raise HostAway("the answer was lost")

    with monkeypatch.context() as patch:
        patch.setattr(world.host, "edit", no_answer)
        with pytest.raises(HostAway):
            _ = await world.submit(write)
    student.sync()
    assert student.text() == "one\ntwo\nthree\n"
    assert isinstance(await world.submit(write), Acknowledgment)
    assert await world.text() == "one\ntwo\nthree\n" == await world.room_text()


async def test_what_somebody_typed_in_a_change_whose_answer_was_lost_is_not_said_twice(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = await world.create_file("a\n")
    student = await Browser(world).open()
    write = Write(transaction=mint(), id=world.entry, content_version=first, content=TextBody(content="b\nc\n"))
    edit = world.host.edit

    async def no_answer(*asked: Any) -> Any:
        _ = await edit(*asked)
        raise HostAway("the answer was lost")

    with monkeypatch.context() as patch:
        patch.setattr(world.host, "edit", no_answer)
        with pytest.raises(HostAway):
            _ = await world.submit(write)
    student.sync()
    student.type(" typed", at=1)
    student.sync()
    assert isinstance(await world.submit(write), Acknowledgment)
    assert await world.text() == "b typed\nc\n" == await world.room_text()
    assert await world.read_version(write.transaction) == "b\nc\n"


async def test_an_outbox_with_such_a_write_opens_the_workspace_all_the_same(world: World) -> None:
    """The write, and all that goes on from it, stays in the browser's queue.
    What has nothing to do with it is answered."""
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

    assert await initialize(outbox) == ([sound.transaction, seen_too.transaction], [])
    world.host.is_away = False
    assert await initialize(outbox) == ([one.transaction for one in outbox], [])
    world.entry = document
    await world.tell()
    assert opened.text() == "three\n"


async def test_a_host_that_hangs_is_waited_for_once(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    """An outbox may have writes to many files, and holds the workspace. The next
    outbox asks again."""
    writes: list[Write] = []
    for _ in range(3):
        first = await world.create_file("one\n")
        _ = await Browser(world).open()
        writes.append(
            Write(transaction=mint(), id=world.entry, content_version=first, content=TextBody(content="two\n"))
        )
    asked: list[str] = []
    read = world.host.read

    async def hang(room: str, _: Any) -> Any:
        asked.append(room)
        raise HostAway("it took too long")

    async def initialize() -> list[UUID]:
        async with world.backend.registry.visit(world.workspace) as controller:
            body = InitializeRequest(outbox=[*writes])
            answer = await controller.submit(lambda: initialize_within(world.backend, controller, world.user, body))
        return answer.applied_transactions

    monkeypatch.setattr(world.host, "read", hang)
    assert await initialize() == [] and len(asked) == 1
    monkeypatch.setattr(world.host, "read", read)
    assert await initialize() == [write.transaction for write in writes]


async def test_the_tutor_is_told_plainly_and_a_browser_to_come_back(
    world: World, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    from main import documents_away

    _ = await world.create_file("one\n")
    _ = await Browser(world).open()
    world.host.is_away = True
    name = await _name(world)
    with pytest.raises(HostAway) as problem:
        _ = await main.revise(workspace=world.workspace, path=name, edit=lambda _: "two\n", user=world.user)
    assert await world.text() == "one\n"
    from starlette.requests import Request

    answer = await documents_away(Request({"type": "http", "method": "POST", "path": "/x", "headers": []}), problem.value)
    assert answer.status_code == 503 and int(answer.headers["Retry-After"]) > 0


async def test_files_placed_together_are_placed_together_or_not_at_all(world: World) -> None:
    """One of them is open, and the host is away."""
    _ = await world.create_file("one\n")
    name = await _name(world)
    student = await Browser(world).open()
    student.type("typed\n", at=0)
    student.sync()
    files = {"a.txt": "new\n", name: "one\ntwo\n"}
    world.host.is_away = True
    with pytest.raises(HostAway):
        _ = await main.place(workspace=world.workspace, files=files, user=world.user)
    assert await _names(world) == {name} and await world.text() == "one\n"

    world.host.is_away = False
    placed = await main.place(workspace=world.workspace, files=files, user=world.user, origin=Origin.TUTOR)
    assert placed.refused_paths == [] and await _names(world) == {name, "a.txt"}
    await world.tell()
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
