"""A file's Yjs document, by itself and as the database keeps it."""

from __future__ import annotations

import time
from uuid import UUID

import pytest
from pycrdt import merge_updates
from sqlmodel import col, delete, select, update

from conftest import TestSession, TestStudent, TestWorkspace
from database.root import db
from wsfs import documents
from wsfs.documents import CONTENT, Document, Documents, Incomplete, build_seed, line_feeds, open_document
from wsfs.merge import Change, Edit, merge
from wsfs.models import DocumentPiece, TextContent, TextContentCache
from wsfs.service import Workspaces
from wsfs.updates import read_state

from .open_files import Browser, World, make_world, text_in

ENTRY, VERSION = UUID(int=1), UUID(int=2)


@pytest.fixture
async def here(test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace) -> World:
    return await make_world(test_session, test_student, test_workspace, "none")


def _typed(on: bytes, *lines: str) -> list[bytes]:
    """The changes of somebody who opens the document `on` and types these."""
    doc = open_document(on)
    changes: list[bytes] = []
    _ = doc.observe(lambda event: changes.append(event.update))
    for line in lines:
        doc[CONTENT] += line
    return changes


def test_a_seed_is_the_same_document_each_time_and_another_s_is_not() -> None:
    seed = build_seed("one\n", entry=ENTRY, version=VERSION)
    assert seed == build_seed("one\n", entry=ENTRY, version=VERSION)
    assert text_in(seed, seed) == "one\n"
    for other in (build_seed("one\n", entry=VERSION, version=VERSION), build_seed("one\n", entry=ENTRY, version=ENTRY)):
        assert text_in(seed, other) == "one\none\n"


def test_whoever_asks_gets_what_they_lack_deletions_too() -> None:
    seed = build_seed("one\ntwo\n", entry=ENTRY, version=VERSION)
    ada = open_document(seed)
    del ada[CONTENT][: len("one\n")]
    without_one = ada.get_update()
    ada[CONTENT] += "three\n"
    whole = ada.get_update()
    document = Document()
    document.take_in(whole)
    for held in (b"", seed, without_one, whole):
        missing = document.encode(open_document(held).get_state())
        assert text_in(held, missing) == text_in(held, missing, missing) == "two\nthree\n"


def test_what_is_typed_here_is_under_an_id_that_every_service_keeps() -> None:
    """Y-Sweet reads 32 bits of a Yjs client id, and pycrdt makes ids of 53.
    What was written into a room was then other characters there than here, and
    said twice wherever the two met."""
    for _ in range(20):
        document = Document()
        document.edit([Edit(at=0, insert="x")])
        (client,) = read_state(document.state)
        assert client < 2**32


def test_a_document_has_line_feeds_whatever_is_put_into_it() -> None:
    document = Document()
    document.take_in(build_seed("é\r\nb\rc\r\r\nd\r\n", entry=ENTRY, version=VERSION))
    assert document.text == "é\nb\nc\n\nd\n" == line_feeds("é\r\nb\rc\r\r\nd\r\n")
    reader = document.encode()
    _ = document.collect()
    document.take_in(*_typed(reader, "e\r\nf\x00\r"))
    document.make_storable()
    assert document.text == "é\nb\nc\n\nd\ne\nf�\n"
    change = document.collect()
    assert change is not None and text_in(reader, change) == document.text
    document.make_storable()
    assert document.collect() is None


def test_a_large_text_full_of_what_it_may_not_have_is_put_right_in_no_time() -> None:
    document = Document()
    document.take_in(*_typed(b"", "\x00x\r\n" * 250_000))
    began = time.monotonic()
    document.make_storable()
    assert time.monotonic() - began < 2, "it took 26 s, and nobody else was answered meanwhile"
    assert document.text == "�x\n" * 250_000


def test_a_line_typed_in_a_long_file_stays_there_when_a_program_changes_all_the_others() -> None:
    """More places than used to be edited one by one: the text between them was
    taken out and put back as new characters, and `by ADA` ended up at the top."""
    before = "".join(f"a{number} = 1\n# note {number}\n" for number in range(700))
    document = Document()
    document.take_in(build_seed(before, entry=ENTRY, version=VERSION))
    ada = open_document(document.encode())
    at = before.index("# note 150\n") + len("# note 150")
    typed: list[bytes] = []
    _ = ada.observe(lambda event: typed.append(event.update))
    ada[CONTENT].insert(at, " by ADA")
    after = before.replace("= 1", "= 2")
    document.edit(merge(before, Change(before=before, after=after)))
    document.take_in(*typed)
    assert document.text == after.replace("# note 150\n", "# note 150 by ADA\n")


def test_a_save_with_a_gap_is_told_from_one_without() -> None:
    seed = build_seed("one\ntwo\n", entry=ENTRY, version=VERSION)
    first, second = _typed(seed, "three\n", "four\n")

    def holding(*updates: bytes) -> Document:
        document = Document()
        for one in updates:
            document.take_in(one)
        return document

    assert holding(seed, first, second).text == "one\ntwo\nthree\nfour\n"
    assert holding(seed, merge_updates(first, second), first).text == "one\ntwo\nthree\nfour\n"
    with pytest.raises(Incomplete) as missing:
        holding(seed, second)
    assert missing.value.state == holding(seed).state

    # A deletion of something that never arrived would be lost without a word.
    ada = open_document(merge_updates(seed, first))
    deletion: list[bytes] = []
    _ = ada.observe(lambda event: deletion.append(event.update))
    del ada[CONTENT][len("one\ntwo\n") : len("one\ntwo\nthree\n")]
    with pytest.raises(Incomplete):
        holding(seed, *deletion)
    assert holding(seed, first, *deletion).text == "one\ntwo\n"

    for nonsense in (b"nonsense", b""):
        with pytest.raises(ValueError):
            holding(seed, nonsense)


async def _save_lines(world: World, count: int) -> Browser:
    _ = await world.create_file("start\n")
    student = await Browser(world).open()
    for number in range(count):
        student.type(f"{number}\n")
        await student.save()
    return student


async def test_a_document_saved_many_times_is_read_back_in_a_few_steps(
    here: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(documents, "PIECE", 10)
    student = await _save_lines(here, 35)
    async with db.session() as session:
        pieces = (await session.exec(select(DocumentPiece).order_by(col(DocumentPiece.position)))).all()
    assert len(pieces) == 4
    here.restart_backend()
    student.type("last\n")
    await student.save()
    assert await here.text() == student.text()
    here.restart_backend()
    assert (await Browser(here).open()).text() == student.text()


async def test_a_document_that_does_not_say_what_the_file_does_is_put_right(
    here: World, caplog: pytest.LogCaptureFixture
) -> None:
    """Neither is written without the other, so one of them was damaged."""
    student = await _save_lines(here, 3)
    async with db.session() as session:
        await session.exec(update(TextContent).where(col(TextContent.size) == len("start\n0\n1\n")).values(update=None))
        await session.commit()
    here.restart_backend()
    student = await Browser(here).open()
    assert student.text() == "start\n0\n1\n2\n" == await here.text()
    assert "put right by its text" in caplog.text
    student.type("on\n")
    await student.save()
    here.restart_backend()
    caplog.clear()
    assert (await Browser(here).open()).text() == "start\n0\n1\n2\non\n" == await here.text()
    assert not caplog.records


async def test_a_file_whose_stored_text_is_damaged_is_saved_from_its_document(here: World) -> None:
    student = await _save_lines(here, 3)
    async with db.session() as session:
        await session.exec(delete(TextContentCache))
        await session.exec(
            update(TextContent).where(col(TextContent.size) == len("start\n0\n1\n")).values(delta=[{"retain": 900}])
        )
        await session.commit()
    here.restart_backend()
    student.type("on\n")
    await student.save()
    assert await here.text() == "start\n0\n1\n2\non\n"


async def test_the_documents_kept_in_memory_are_the_last_ones_used(here: World) -> None:
    schema = Workspaces()
    kept = Documents(schema.text, most=300)
    for number in range(4):
        document = Document()
        document.edit([Edit(at=0, insert="x" * 100)])
        document.version = VERSION
        kept.keep(UUID(int=number), document)
    assert [kept.peek(UUID(int=number), VERSION) is not None for number in range(4)] == [False, False, True, True]
    assert kept.peek(UUID(int=3), ENTRY) is None, "not as another version than it says"


async def test_a_character_the_database_can_not_hold_is_replaced_for_everybody(here: World) -> None:
    _ = await here.create_file("one\n")
    student = await Browser(here).open()
    student.type("a\x00b\x00\n")
    student.sync()
    await student.save()
    assert await here.text() == "one\na�b�\n"
    assert student.text() == "one\na�b�\n"
    student.type("on\n")
    await student.save()
    assert await here.text() == student.text()
