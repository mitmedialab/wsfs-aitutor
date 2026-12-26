"""A file's Yjs document, by itself and as the database keeps it."""

from __future__ import annotations

import time
from base64 import b64encode
from collections.abc import Awaitable, Callable
from uuid import UUID, uuid4

import pytest
from pycrdt import merge_updates
from sqlmodel import col, delete, select, update

from conftest import TestSession, TestStudent, TestWorkspace
from database.root import db
from wsfs import documents
from wsfs.contract import Refusal, Rejection, Save
from wsfs.documents import CONTENT, Document, Documents, Incomplete, build_seed, line_feeds, open_document
from wsfs.merge import Change, Edit, merge
from wsfs.models import DocumentPiece, TextContent, TextContentCache
from wsfs.service import Workspaces
from wsfs.updates import read_state

from .open_files import Browser, Disk, World, make_world, text_in, world  # noqa: F401 (a fixture)

NAME, VERSION = UUID(int=1), UUID(int=2)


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


def test_two_documents_of_one_text_are_two() -> None:
    """Which is why each has a name: nothing else tells their characters apart."""
    seed = build_seed("one\n")
    assert text_in(seed, seed) == "one\n"
    assert text_in(seed, build_seed("one\n")) == "one\none\n"


def test_whoever_asks_gets_what_they_lack_deletions_too() -> None:
    seed = build_seed("one\ntwo\n")
    ada = open_document(seed)
    del ada[CONTENT][: len("one\n")]
    without_one = ada.get_update()
    ada[CONTENT] += "three\n"
    whole = ada.get_update()
    document = Document(NAME)
    document.take_in(whole)
    for held in (b"", seed, without_one, whole):
        missing = document.encode(open_document(held).get_state())
        assert text_in(held, missing) == text_in(held, missing, missing) == "two\nthree\n"


def test_what_is_typed_here_is_under_an_id_that_every_service_keeps() -> None:
    """Y-Sweet reads 32 bits of a Yjs client id, and pycrdt makes ids of 53.
    What was written into a room was then other characters there than here, and
    said twice wherever the two met."""
    for _ in range(20):
        document = Document(NAME)
        document.edit([Edit(at=0, insert="x")])
        (client,) = read_state(document.state)
        assert client < 2**32


def test_a_document_has_line_feeds_whatever_is_put_into_it() -> None:
    document = Document(NAME)
    document.take_in(build_seed("é\r\nb\rc\r\r\nd\r\n"))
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
    document = Document(NAME)
    document.take_in(*_typed(b"", "\x00x\r\n" * 250_000))
    began = time.monotonic()
    document.make_storable()
    assert time.monotonic() - began < 2, "it took 26 s, and nobody else was answered meanwhile"
    assert document.text == "�x\n" * 250_000


def test_a_line_typed_in_a_long_file_stays_there_when_a_program_changes_all_the_others() -> None:
    """More places than used to be edited one by one: the text between them was
    taken out and put back as new characters, and `by ADA` ended up at the top."""
    before = "".join(f"a{number} = 1\n# note {number}\n" for number in range(700))
    document = Document(NAME)
    document.take_in(build_seed(before))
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
    seed = build_seed("one\ntwo\n")
    first, second = _typed(seed, "three\n", "four\n")

    def holding(*updates: bytes) -> Document:
        document = Document(NAME)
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


async def _damage_a_change() -> None:
    changed = update(TextContent).where(col(TextContent.size) == len("start\n0\n1\n"))
    async with db.session() as session:
        await session.exec(changed.values(update=None))
        await session.commit()


async def _damage_the_pieces() -> None:
    async with db.session() as session:
        await session.exec(update(DocumentPiece).values(update=b"x"))
        await session.commit()


async def _forget_every_document() -> None:
    """As going back to the revision before documents, and on again, does."""
    async with db.session() as session:
        await session.exec(delete(DocumentPiece))
        await session.exec(update(TextContent).values(update=None, merges=None, document=None))
        await session.commit()


MADE_AGAIN = [_damage_a_change, _damage_the_pieces, _forget_every_document]


@pytest.mark.parametrize("made_again", MADE_AGAIN, ids=lambda how: how.__name__.strip("_"))
async def test_a_document_made_again_is_another_and_nobody_s_copy_of_the_first_is_merged_with_it(
    here: World, made_again: Callable[[], Awaitable[None]]
) -> None:
    """What the file says is right, and every character of it is a new one."""
    ada, bob = await _save_lines(here, 3), await Browser(here).open()
    away = await Browser(here, user=ada.user).open()
    away.close()
    here.tabs.remove(bob)
    away.type("typed offline\n")
    away.capture()
    first = here.named
    await made_again()
    here.restart_backend()

    ada.type("open all along\n")
    await ada.save()
    assert ada.text() == "start\n0\n1\n2\n" == await here.text()
    assert ada.disk.drafts == ["start\n0\n1\n2\nopen all along\n"]
    assert here.named != first
    ada.type("on\n")
    await ada.save()
    assert await here.text() == "start\n0\n1\n2\non\n"

    bob.sync()  # still in the first one's room
    assert (await Browser(here).open()).text() == await here.text()
    back = await Browser(here, away.disk).open()
    await back.save()
    assert back.text() == "start\n0\n1\n2\non\n" == await here.text()
    assert back.disk.drafts == ["start\n0\n1\n2\ntyped offline\n"]

    here.restart_backend()
    assert (await Browser(here).open()).text() == await here.text()
    assert here.room_text() == await here.text()


async def test_a_program_writes_a_file_whose_document_is_made_again(here: World) -> None:
    ada = await _save_lines(here, 3)
    await _damage_the_pieces()
    here.restart_backend()
    _ = await here.write("# by a program\n" + await here.text())
    assert await here.text() == "# by a program\nstart\n0\n1\n2\n" == ada.text()
    assert ada.document == here.named


async def test_a_save_of_another_document_is_refused_and_no_part_of_it_kept(here: World) -> None:
    """Whatever a browser does, one file's text is never in it twice."""
    ada = await _save_lines(here, 1)
    whole = b64encode(ada.doc.get_update()).decode()
    save = Save(transaction=uuid4(), id=here.entry, document=uuid4(), update=whole)
    answer = await here.submit(save)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.OTHER_DOCUMENT
    assert await here.text() == "start\n0\n"
    assert await here.refused() == []


async def test_a_file_made_empty_has_a_document_its_maker_can_name(here: World) -> None:
    """A browser lets its person type in a file it has just made, before anybody answers."""
    version = await here.create_file("")
    ada = Browser(here, Disk(document=here.entry))
    ada.type("typed at once\n")
    await ada.save()
    assert await here.text() == "typed at once\n"
    assert here.named == here.entry

    # Once somebody has written it, another document of it isn't that one.
    await _forget_every_document()
    here.restart_backend()
    assert (await Browser(here).open()).text() == "typed at once\n"
    assert here.named != here.entry
    assert version != (await here.read())[0]


async def test_what_an_older_app_left_in_a_room_is_not_the_document_s(world: World) -> None:
    """Its rooms went by the file's id alone, and hold other characters."""
    _ = await world.create_file("one\n")
    world.rooms[str(world.entry)] = open_document(build_seed("one\ntwo\n"))
    ada = await Browser(world).open()
    ada.type("two\n")
    await ada.save()
    _ = await world.write("one\ntwo\nby a program\n")
    assert await world.text() == "one\ntwo\nby a program\n" == ada.text()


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
        document = Document(NAME)
        document.edit([Edit(at=0, insert="x" * 100)])
        document.version = VERSION
        kept.keep(UUID(int=number), document)
    assert [kept.peek(UUID(int=number), VERSION) is not None for number in range(4)] == [False, False, True, True]
    assert kept.peek(UUID(int=3), NAME) is None, "not as another version than it says"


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
