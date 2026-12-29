"""A file's Yjs document as it is stored (`wsfs/documents.py`), and what the
documents' host asks of it (`routes/internal_documents.py`).

The host is stood in for (`stand_in_host.py`), by hand where a test asks for
something it wouldn't do.
"""

from __future__ import annotations

import asyncio
from base64 import b64decode, b64encode
from dataclasses import replace
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlalchemy import update
from sqlmodel import col, delete, select
from sqlmodel.ext.asyncio.session import AsyncSession

from conftest import TestSession
from database.models.user import User
from database.root import db
from database.sqlmodel_utils.associations import now
from routes.filesystems import Access
from utils.base58 import encode_uuid
from wsfs import documents, limits, main
from wsfs.backend import get_backend
from wsfs.contract import Acknowledgment, Delete, Event, InitializeRequest, Refusal, Rejection, Save, SeenVersions, Undelete
from wsfs.host import name_room
from wsfs.minted import mint
from wsfs.models import DocumentUpdate, FileDocument, Origin, TextContent
from wsfs.service import Workspaces
from wsfs.stream import Positions
from wsfs.text import DamagedText

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]
from .saves import _write_bytes  # pyright: ignore[reportPrivateUsage]
from .stand_in_host import STAND_IN, build_seed, open_document, text_of


def test_everybody_begins_a_document_with_the_same_characters() -> None:
    """The bytes that `hocuspocus/test/seed.test.ts` and the frontend's test hold."""
    name = UUID("22222222-2222-4222-8222-22222222abcd")
    seed = build_seed(name, "h\u00e9llo\r\nw\u00f6rld \U0001f389\rend")
    assert b64encode(seed).decode() == "AQHN14qRAgAEAQdjb250ZW50FmjDqWxsbwp3w7ZybGQg8J+OiQplbmQA"
    assert b64encode(build_seed(name, "")).decode() == "AAA="


async def _row(entry: UUID) -> FileDocument | None:
    async with db.session() as session:
        return await session.get(FileDocument, entry)


async def _updates(entry: UUID) -> list[str]:
    """The keys of what waits, oldest first."""
    async with db.session() as session:
        rows = await session.exec(
            select(DocumentUpdate.key).where(col(DocumentUpdate.entry_id) == entry).order_by(col(DocumentUpdate.id))
        )
        return [str(key) for key in rows]


async def _load(entry: UUID, name: UUID) -> tuple[int, Any]:
    answer = await STAND_IN.ask("GET", f"{entry}/{name}", params={"loader": str(STAND_IN.loader)})
    return answer.status_code, answer.json()


def _says(text: str, revision: int, **more: Any) -> dict[str, Any]:
    state = b64encode(f"a state that says {text!r}".encode()).decode()  # nobody here reads it
    return {"state": state, "text": text, "revision": revision, "quiet": True, "absorbed": [], **more}


async def _store(entry: UUID, name: UUID, says: dict[str, Any]) -> tuple[int, Any]:
    answer = await STAND_IN.ask("PUT", f"{entry}/{name}", json=says)
    return answer.status_code, answer.json()


# -- a document begins, and ends --


async def test_a_file_has_a_document_once_somebody_opens_it(world: World) -> None:
    first = await world.create_file("one\n")
    second = await world.write("two\n")
    assert await _row(world.entry) is None and world.host.pulls == [], "a program's file is just text"

    stored = {"state": None, "seed": "two\n", "revision": 0, "updates": [], "includes": str(second)}
    assert await _load(world.entry, second) == (200, stored)
    row = await _row(world.entry)
    assert row is not None and (row.name, row.state, row.revision) == (second, None, 0)
    assert await _load(world.entry, second) == (200, stored)
    for other in (first, uuid4(), world.entry):
        assert (await _load(world.entry, other))[0] == 409
        assert (await _store(world.entry, other, _says("x", 1)))[0] == 409
    assert await world.text() == "two\n"


async def test_what_is_no_file_of_text_has_no_document(world: World) -> None:

    first = await world.create_file("one\n")
    assert (await _load(uuid4(), first))[0] == 404
    await _write_bytes(world)
    version, status = first, 404
    assert (await _load(world.entry, version))[0] == status
    assert (await _store(world.entry, version, _says("x", 1)))[0] == status


async def test_the_host_is_told_when_a_document_can_t_be_read_and_not_that_there_is_no_file(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both are 404 to the host, which stops asking either way. Its log says
    which, from what it is answered."""
    first = await world.create_file("one\n")
    assert (await _load(world.entry, first))[0] == 200

    async def damaged(*_: Any) -> Any:
        raise DamagedText("a delta of it does not fit")

    monkeypatch.setattr(documents, "read", damaged)
    assert await _load(world.entry, first) == (404, {"detail": "its document can't begin: a delta of it does not fit"})
    assert await _load(uuid4(), first) == (404, {"detail": "no such file of text"})


async def test_the_first_save_begins_a_document_the_host_never_heard_of(world: World) -> None:
    """Somebody opened the file with the host away, and with a copy of it."""
    first = await world.create_file("one\n")
    world.host.is_away = True
    ada = Browser(world)
    world.tabs.append(ada)
    await ada._begin(first, first, "one\n")  # pyright: ignore[reportPrivateUsage]
    ada.type("two\n")
    await ada.save()
    assert await world.document() == first
    world.host.is_away = False
    assert await world.room_text() == "one\ntwo\n"


async def test_two_who_begin_a_document_at_once_have_the_same(world: World) -> None:
    """In an empty file too, which its maker types in before anybody answers."""
    first = await world.create_file("")
    ada, bob = await Browser(world).open(), await Browser(world).open()
    world.host.restart()
    ada.leave()
    bob.leave()
    ada.type("Ada's\n")
    bob.type("Bob's\n")
    await ada.save()
    await bob.save()
    await world.rest()
    assert sorted((await world.text()).splitlines()) == ["Ada's", "Bob's"]
    assert await world.document() == first


async def test_a_document_ends_with_the_text_and_later_text_begins_another(world: World) -> None:

    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("typed\n")
    await ada.save()
    ada.leave()
    ada.type("late\n")
    late, room = ada.capture(), await world.room()
    await _write_bytes(world)
    await world.backend.errands.wait_until_done()
    assert world.host.closed == [(room, None)]
    assert await _row(world.entry) is None and await _updates(world.entry) == []

    again = await world.write("text again\n")
    assert await world.document() == again != first
    assert ada.document == again and ada.text() == "text again\n"
    assert late.document == first
    answer = await world.submit(late)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.OTHER_DOCUMENT
    assert await world.beside() == [(Refusal.OTHER_DOCUMENT, "one\ntyped\nlate\n")]
    assert await world.text() == "text again\n"
    await world.check_what_was_sent()


async def test_a_file_from_windows_begins_with_line_feeds_and_is_not_changed_by_being_opened(world: World) -> None:
    first = await world.create_file("a\r\nb\rc")
    ada = await Browser(world).open()
    assert ada.text() == "a\nb\nc"
    await world.rest()
    assert await world.read() == (first, "a\r\nb\rc")
    ada.type("!\n")
    ada.sync()
    await world.rest()
    assert await world.text() == "a\nb\nc!\n"


# -- the host stores --


async def test_only_what_is_newer_is_stored(world: World) -> None:
    first = await world.create_file("one\n")
    _ = await _load(world.entry, first)
    assert (await _store(world.entry, first, _says("five\n", 5)))[1]["updates"] == []
    for late in (4, 5):
        assert (await _store(world.entry, first, _says("late\n", late)))[1]["updates"] == []
        row = await _row(world.entry)
        assert row is not None and row.revision == 5 and row.state == b"a state that says 'five\\n'"
    assert await world.text() == "five\n"
    _ = await _store(world.entry, first, _says("six\n", 2**53))
    assert await world.text() == "six\n"
    assert (await _load(world.entry, first))[1]["revision"] == 2**53


async def test_what_browsers_brought_waits_until_the_host_says_it_has_it(world: World) -> None:
    world.host.acts = False
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    world.host.restart()
    ada.leave()
    for line in ("two\n", "three\n", "four\n"):
        ada.type(line)
        await ada.save()
    ids = await _updates(world.entry)
    assert len(ids) == 3
    waiting = (await _load(world.entry, first))[1]["updates"]
    assert [one["key"] for one in waiting] == ids and "user" not in waiting[0]
    assert [one["id"] for one in waiting] == sorted(one["id"] for one in waiting)
    everything = open_document(build_seed(first, "one\n"), *(b64decode(one["update"]) for one in waiting))
    assert text_of(everything) == "one\ntwo\nthree\nfour\n"

    # By key, and in no order: the one in the middle may be the one it has.
    _, answer = await _store(world.entry, first, _says("one\nthree\n", 1, absorbed=[ids[1], str(uuid4())]))
    assert [one["key"] for one in answer["updates"]] == [ids[0], ids[2]]
    assert await _updates(world.entry) == [ids[0], ids[2]]
    # What comes too late lets go of nothing: what is stored may not have it.
    # Everything that waits is listed, whatever it named.
    _, answer = await _store(world.entry, first, _says("one\ntwo\nthree\nfour\n", 1, absorbed=ids))
    assert [one["key"] for one in answer["updates"]] == [ids[0], ids[2]] == await _updates(world.entry)
    assert await world.text() == "one\ntwo\nthree\nfour\n", "no quiet version while something waits"
    _ = await _store(world.entry, first, _says("one\ntwo\nthree\nfour\n", 2, absorbed=ids))
    assert await _updates(world.entry) == []


async def test_a_save_with_nothing_new_leaves_nothing_waiting(world: World) -> None:
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    world.host.acts = False
    save = ada.capture()
    assert isinstance(await world.submit(save), Acknowledgment)
    assert await _updates(world.entry) == [] and await world.read_version(save.transaction) == "one\n"


async def test_what_is_typed_is_a_version_once_it_is_quiet_and_is_nobodys(
    world: World, test_session: TestSession
) -> None:
    bob = await User(email=encode_uuid(uuid4())).create(test_session)
    first = await world.create_file("one\n")
    room = await world.room()
    ada, other = await Browser(world).open(), await Browser(world, user=bob.id).open()
    ada.type("Ada's\n")
    ada.sync()
    other.sync()
    other.type("Bob's\n")
    other.sync()
    _ = await world.host.store(room, quiet=False)
    assert await world.read() == (first, "one\n"), "somebody is typing"
    row = await _row(world.entry)
    assert row is not None and row.state is not None

    world.streams_lag = True
    await world.rest()
    version, text = await world.read()
    assert text == "one\nAda's\nBob's\n"
    [event] = ada.told
    assert (event.type, event.transaction, event.document) == (Event.WRITE, version, first)
    assert (event.user, event.origin) == (None, Origin.MERGE), "neither of them had it on screen when it was made"
    assert "user" not in event.payload() and event.payload()["origin"] == "merge"
    await world.rest()
    assert (await world.read())[0] == version, "a version once"
    await world.check_whose_each_version_is()


async def test_a_version_the_host_makes_is_a_merge_with_no_author_whoever_it_names(world: World) -> None:
    """The host's rule is its own: it has seen no version but the first, and
    each of these becomes what the file says."""
    first = await world.create_file("one\n")
    _ = await _load(world.entry, first)
    for revision, more in enumerate(({}, {"user": None}, {"user": str(world.user)}, {"user": str(uuid4())}), start=1):
        assert (await _store(world.entry, first, _says(f"{revision}\n", revision, **more)))[0] == 200
        async with db.session() as session:
            version, text = await world.read()
            row = await session.get(TextContent, version)
            assert row is not None and text == f"{revision}\n"
            assert (row.user_id, row.origin) == (None, Origin.MERGE)


async def test_a_deleted_file_s_document_is_stored_and_makes_no_version(world: World) -> None:
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    assert isinstance(await world.submit(Delete(transaction=mint(), id=world.entry, seen_versions=seen)), Acknowledgment)
    ada.type("typed\n")
    ada.sync()
    assert await world.host.store(await world.room()) == 200
    assert await world.read() == (first, "one\n")
    row = await _row(world.entry)
    assert row is not None and row.state is not None
    assert text_of(open_document(row.state)) == "one\ntyped\n"


async def test_the_head_is_the_newest_that_knew_the_one_before(world: World) -> None:
    """Two people type at once, and each saves what their own screen says. The
    file says one of them, and then both."""
    _ = await world.create_file("one\n")
    ada, bob = await Browser(world).open(), await Browser(world).open()
    world.host.acts = False
    world.streams_lag = True
    ada.type("Ada's\n")
    bob.type("Bob's\n", at=0)
    ada.sync()
    await ada.save()
    saved = bob.capture()
    answer = await world.submit(saved)
    assert isinstance(answer, Acknowledgment) and answer.draft
    assert await world.text() == "one\nAda's\n"
    assert await world.read_version(saved.transaction) == "Bob's\none\n"
    world.host.acts = True
    await world.host.settle(await world.room())
    assert await world.text() == "Bob's\none\nAda's\n"
    await world.check_what_was_sent()


async def test_a_screen_is_never_replaced_by_what_the_host_says(world: World) -> None:
    """The host's version of the moment is another version, not another text of
    the one that was saved."""
    _ = await world.create_file("one\n")
    ada, bob = await Browser(world).open(), await Browser(world).open()
    bob.type("Bob's\n")
    bob.sync()
    ada.type("Ada's\n", at=0)
    save = ada.capture()  # Bob's typing has not reached her screen
    assert isinstance(await world.submit(save), Acknowledgment)
    assert await world.read_version(save.transaction) == "Ada's\none\n"
    assert await world.text() == "Ada's\none\nBob's\n"
    assert [text for _, text in await world.versions()][-2:] == ["Ada's\none\n", "Ada's\none\nBob's\n"]


# -- what the host missed --


async def test_the_host_finds_what_it_was_not_told_of(world: World) -> None:
    first = await world.create_file("one\n")
    world.host.is_away = True
    ada = Browser(world)
    world.tabs.append(ada)
    await ada._begin(first, first, "one\n")  # pyright: ignore[reportPrivateUsage]
    ada.type("two\n")
    await ada.save()
    world.host.is_away = False
    assert (await world.host.ask("GET", "waiting")).json() == [], "it may be on its way"
    async with db.session() as session:
        await session.exec(update(DocumentUpdate).values(created=now() - timedelta(seconds=6)))
        await session.commit()
    assert await _owed(world) == [first]

    seen = SeenVersions(
        name_version=first, parent_version=first, deleted_version=first, content_version=(await world.read())[0]
    )
    gone = Delete(transaction=mint(), id=world.entry, seen_versions=seen)
    assert isinstance(await world.submit(gone), Acknowledgment)
    assert (await world.host.ask("GET", "waiting")).json() == [], "a deleted file's is asked for by an undelete"


async def _owed(world: World, *, aged: bool = False) -> list[UUID]:
    """The documents of the file that the host is to come for, by what it is
    told when it asks. `aged`: after everything has waited for a while."""
    if aged:
        long_ago = now() - timedelta(seconds=6)
        async with db.session() as session:
            await session.exec(update(DocumentUpdate).values(created=long_ago))
            await session.exec(
                update(FileDocument).where(col(FileDocument.owed_since).is_not(None)).values(owed_since=long_ago)
            )
            await session.commit()
    listed = (await world.host.ask("GET", "waiting")).json()
    assert [one["since"] for one in listed] == sorted(one["since"] for one in listed), "the oldest first"
    return [UUID(one["name"]) for one in listed if one["entry"] == str(world.entry)]


async def test_a_save_that_brings_nothing_is_come_for_though_the_host_never_heard_of_it(world: World) -> None:
    """The document says what a classmate typed, and the file said so too. A
    page that heard of that version and never got its words saves what it
    shows: the file says less than the document now, and no update waits. The
    host was not told. It owes the document a look all the same."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("adas\n")
    ada.sync()
    await world.rest()
    head, text = await world.read()
    assert text == "one\nadas\n" and await _owed(world, aged=True) == [], "all is paid"

    world.host.acts = False
    behind = Save(transaction=mint(), id=world.entry, document=first, content_version=head, content="one\n", update="AAA=")
    assert isinstance(await world.submit(behind), Acknowledgment)
    assert await world.text() == "one\n" and await _updates(world.entry) == []
    assert await _owed(world) == [], "the host may be on its way"
    assert await _owed(world, aged=True) == [first]

    world.host.acts = True
    await world.host.sweep()
    assert await world.text() == "one\nadas\n"
    assert await _owed(world, aged=True) == []


async def test_what_was_stored_while_people_typed_is_come_for_when_the_host_died_and_they_left(world: World) -> None:
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("typed\n")
    ada.sync()
    assert await world.host.store(await world.room(), quiet=False) == 200
    world.host.restart()
    ada.close()
    assert await world.text() == "one\n" and await _updates(world.entry) == []
    assert await _owed(world) == [] and await _owed(world, aged=True) == [first]

    await world.host.sweep()
    assert await world.text() == "one\ntyped\n" and await _owed(world, aged=True) == []


async def test_a_store_while_people_type_puts_off_being_asked(world: World) -> None:
    """The host that says so has the document open. It is asked only once it
    has been silent for a while."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("typed\n")
    ada.sync()
    room = await world.room()
    assert await world.host.store(room, quiet=False) == 200
    assert await _owed(world, aged=True) == [first]
    assert await world.host.store(room, quiet=False) == 200
    assert await _owed(world) == []
    # A store that is too late pays nothing.
    path, says = world.host.say(room, quiet=True)
    assert (await world.host.ask("PUT", path, json=says | {"revision": 1})).status_code == 200
    assert await _owed(world, aged=True) == [first]


async def test_what_is_owed_is_owed_since_the_first_that_asked_for_it(world: World) -> None:
    """The one that has waited longest is come for first, and a document that
    is saved in every few seconds is not put off for good by that."""
    first = await world.create_file("one\n")
    world.host.is_away = True
    ada = Browser(world)
    world.tabs.append(ada)
    await ada._begin(first, first, "one\n")  # pyright: ignore[reportPrivateUsage]
    ada.type("two\n")
    await ada.save()
    assert await _owed(world, aged=True) == [first]
    since = (await _row(world.entry)).owed_since  # pyright: ignore[reportOptionalMemberAccess]
    async with db.session() as session:  # nothing waits but what is owed
        await session.exec(delete(DocumentUpdate))
        await session.commit()
    ada.type("three\n")
    await ada.save()
    assert (await _row(world.entry)).owed_since == since  # pyright: ignore[reportOptionalMemberAccess]
    async with db.session() as session:
        await session.exec(delete(DocumentUpdate))
        await session.commit()
    assert await _owed(world) == [first]


async def test_a_deleted_file_s_document_is_not_come_for_though_it_is_owed(world: World) -> None:
    """Nothing it says is a version until an undelete, and a host that is
    asked to come for what it can do nothing about says that it is behind for
    as long as the file is deleted."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("typed\n")
    ada.sync()
    assert await world.host.store(await world.room(), quiet=False) == 200
    assert await _owed(world, aged=True) == [first]
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    assert isinstance(await world.submit(Delete(transaction=mint(), id=world.entry, seen_versions=seen)), Acknowledgment)
    assert (await _row(world.entry)).owed_since is not None  # pyright: ignore[reportOptionalMemberAccess]
    assert await _owed(world, aged=True) == []


async def test_a_key_lets_go_of_nothing_that_waits_for_another_file(world: World) -> None:
    """Neither what a browser brought nor a write."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    world.host.acts = False
    ada.type("typed\n")
    await ada.save()
    _ = await world.write("two\n")
    one, keys = world.entry, await _updates(world.entry)
    assert len(keys) == 2
    second = await world.create_file("x\n")
    assert (await _load(world.entry, second))[0] == 200
    status, _ = await _store(world.entry, second, _says("x\n", 1, absorbed=keys, wrote=keys[1]))
    assert status == 200 and await _updates(one) == keys


async def test_what_was_typed_in_a_deleted_file_is_come_for_once_it_is_back(world: World) -> None:
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    gone = Delete(transaction=mint(), id=world.entry, seen_versions=seen)
    assert isinstance(await world.submit(gone), Acknowledgment)
    ada.type("typed\n")
    ada.sync()
    assert await world.host.store(await world.room()) == 200
    assert await world.text() == "one\n" and await _owed(world, aged=True) == [], "nothing of a deleted file is a version"

    world.host.is_away = True  # it is not told
    assert isinstance(await world.submit(Undelete(transaction=mint(), id=world.entry)), Acknowledgment)
    world.host.is_away = False
    assert await world.text() == "one\n"
    assert await _owed(world) == [] and await _owed(world, aged=True) == [first]

    await world.host.sweep()
    assert await world.text() == "one\ntyped\n" and await _owed(world, aged=True) == []


async def test_a_document_is_loaded_as_it_was_at_one_moment(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    """Loading takes no lock. A store that lets a write go between two
    statements of it would hand the host that write beside a state that has
    it, to be made of the document twice."""
    world.host.acts = False
    first = await world.create_file("one\n")
    _ = await _load(world.entry, first)
    _ = await world.write("one\ntwo\n")
    [write] = await _updates(world.entry)
    statements = 0
    read = AsyncSession.execute

    async def read_and_store_meanwhile(self: AsyncSession, *given: Any, **named: Any) -> Any:
        nonlocal statements
        result = await read(self, *given, **named)
        statements += 1
        if statements == 1:
            monkeypatch.setattr(AsyncSession, "execute", read)
            assert (await _store(world.entry, first, _says("one\ntwo\n", 7, quiet=False, wrote=write)))[0] == 200
        return result

    async with db.session() as session:
        monkeypatch.setattr(AsyncSession, "execute", read_and_store_meanwhile)
        document = await documents.read(session, get_backend().schema.text, world.entry, first)
    assert document is not None and statements == 1
    assert (document.revision, [str(one.key) for one in document.updates]) in ((0, [write]), (7, []))


async def test_the_host_is_told_which_version_the_document_includes(world: World) -> None:
    """...once it has what is stored and every update listed with that: the
    newest, unless a write waits, and then the one before the oldest write."""
    world.host.acts = False
    first = await world.create_file("one\n")
    assert (await _load(world.entry, first))[1]["includes"] == str(first)
    ada = await Browser(world).open()
    ada.type("two\n")
    await ada.save()
    saved = (await world.read())[0]
    loaded = (await _load(world.entry, first))[1]
    assert (loaded["includes"], len(loaded["updates"])) == (str(saved), 1), "its words are in the update listed"

    written = await world.write("one\ntwo\nthree\n")
    again = await world.write("one\ntwo\nthree\nfour\n")
    update, write, later = await _updates(world.entry)
    assert (await _load(world.entry, first))[1]["includes"] == str(saved)
    _, answer = await _store(world.entry, first, _says("one\ntwo\n", 1, absorbed=[update]))
    assert answer["includes"] == str(saved) and (await world.read())[0] == again
    _, answer = await _store(world.entry, first, _says("one\ntwo\nthree\n", 2, quiet=False, wrote=write))
    assert answer["includes"] == str(written), "the write after it waits"
    assert (await _store(world.entry, first, _says("late\n", 1)))[1]["includes"] == str(written)
    _, answer = await _store(world.entry, first, _says("one\ntwo\nthree\nfour\n", 3, quiet=False, wrote=later))
    assert answer["includes"] == str(again) == (await _load(world.entry, first))[1]["includes"]
    # The version that a store makes is the one it answers with.
    _, answer = await _store(world.entry, first, _says("one\ntwo\nthree\nfour\nfive\n", 4))
    merged, text = await world.read()
    assert text.endswith("five\n") and answer["includes"] == str(merged) != str(again)

    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=merged)
    gone = Delete(transaction=mint(), id=world.entry, seen_versions=seen)
    assert isinstance(await world.submit(gone), Acknowledgment)
    assert (await _load(world.entry, first))[1]["includes"] is None
    assert (await _store(world.entry, first, _says("six\n", 5)))[1]["includes"] is None


async def test_the_host_s_version_is_told_of_again_when_it_stores_the_same_once_more(world: World) -> None:
    """Its store was committed and the answer lost: nobody heard of the version
    then. It stores again, which makes nothing, and everybody is told."""
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("typed\n")
    ada.sync()
    world.streams_lag = True
    room = await world.room()
    assert await world.host.store(room) == 200
    version, text = await world.read()
    assert text == "one\ntyped\n"
    while not world.queue.empty():  # as if it had never been said
        _ = world.queue.get_nowait()
    assert await world.host.store(room) == 200
    await world.tell()
    assert [(event.type, event.transaction) for event in ada.told] == [(Event.WRITE, version)]
    assert (await world.read())[0] == version, "and no second version"
    # Not of somebody's own save, which was answered and told of then.
    await ada.save()
    saved = (await world.read())[0]
    ada.told.clear()
    while not world.queue.empty():
        _ = world.queue.get_nowait()
    assert await world.host.store(room) == 200
    await world.tell()
    assert ada.told == [] and (await world.read())[0] == saved


async def test_the_host_finds_a_write_it_could_not_merge(world: World) -> None:
    """A write alone waits, in a document nobody has open, and is asked for
    like what browsers bring. Storing the same copy again, when the answer to
    the first was lost, lets nothing more go."""
    world.host.merges = False
    first = await world.create_file("one\n")
    _ = await _load(world.entry, first)
    world.host.restart()
    written = await world.write("one\ntwo\n")
    assert await _updates(world.entry) != [] and await _owed(world) == []
    assert await _owed(world, aged=True) == [first]

    world.host.merges = True
    await world.host.settle(name_room(world.entry, first))
    assert await _updates(world.entry) == [] and await _owed(world, aged=True) == []
    assert await world.room_text() == await world.text() == "one\ntwo\n"
    assert (await world.read())[0] == written

    row = await _row(world.entry)
    assert row is not None
    ada = await Browser(world).open()
    world.host.acts = False
    ada.type("three\n")
    await ada.save()
    [brought] = await _updates(world.entry)
    again = _says("one\ntwo\n", row.revision, quiet=False, absorbed=[brought], wrote=brought)
    assert [one["key"] for one in (await _store(world.entry, first, again))[1]["updates"]] == [brought]
    assert await _updates(world.entry) == [brought], "nothing newer was stored, so nothing is let go"
    _, answer = await _store(world.entry, first, {**again, "revision": row.revision + 1, "absorbed": []})
    assert [one["key"] for one in answer["updates"]] == [brought], "no update is let go as a write"


async def test_a_host_started_again_goes_on_from_what_is_stored(world: World) -> None:
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("two\n")
    ada.sync()
    await world.rest()
    before = await world.room()
    world.host.restart()
    assert await world.room_text() == "one\ntwo\n" and await world.room() == before
    await ada.reconnect()
    ada.type("three\n")
    ada.sync()
    await world.rest()
    assert await world.text() == "one\ntwo\nthree\n"


# -- who may ask --


@pytest.mark.parametrize("secret", ["", "wrong", "only-for-test", "only-for-testsx"])
async def test_nobody_but_the_host_is_answered(world: World, secret: str) -> None:
    first = await world.create_file("one\n")
    asked = (("GET", "waiting"), ("GET", f"{world.entry}/{first}"), ("PUT", f"{world.entry}/{first}"))
    for method, path in asked:
        says = {"json": _says("theirs\n", 9)} if method == "PUT" else {}
        assert (await world.host.ask(method, path, secret=secret, **says)).status_code == 401
    assert await world.text() == "one\n" and await _row(world.entry) is None


async def _merge(world: World, text: str, base: UUID, after: UUID, **more: Any) -> tuple[int, Any]:
    says = {"entry": str(world.entry), "text": text, "base": str(base), "after": str(after)}
    answer = await world.host.ask("POST", "/internal/merge", json=says, **more)
    return answer.status_code, answer.json()


async def test_the_host_is_told_what_a_write_changes_in_what_the_document_says_now(world: World) -> None:
    """Counted in UTF-16 units, with line feeds in all three texts, and nothing
    is written by asking."""
    world.host.acts = False
    first = await world.create_file("\U0001f389 one\r\ntwo\r\n")
    _ = await _load(world.entry, first)
    written = await world.write("\U0001f389 one\r\ntwo\r\nthree\r\n")
    waiting = (await _load(world.entry, first))[1]["updates"]
    assert [(one["kind"], one["update"], one["base"], one["after"]) for one in waiting] == [
        ("write", None, str(first), str(written))
    ]

    assert await _merge(world, "zero\n\U0001f389 one\ntwo\n", first, written) == (
        200,
        {"edits": [{"at": 16, "remove": 0, "insert": "three\n"}]},
    )
    assert await _merge(world, "\U0001f389 one\r\ntwo\r\n", first, written) == (
        200,
        {"edits": [{"at": 11, "remove": 0, "insert": "three\n"}]},
    )
    assert (await _merge(world, "\U0001f389 one\ntwo\nthree\n", first, written))[1] == {"edits": []}, "it is there"
    assert (await _merge(world, "x", first, written, secret="not the host's"))[0] == 401
    assert [one["key"] for one in (await _load(world.entry, first))[1]["updates"]] == [waiting[0]["key"]]
    assert await world.text() == "\U0001f389 one\r\ntwo\r\nthree\r\n"


async def test_only_versions_of_the_file_s_own_text_are_merged(world: World) -> None:
    first = await world.create_file("one\n")
    second = await world.write("one\ntwo\n")
    theirs = await World(world.workspace, world.user).create_file("one\n")
    for base, after in ((first, theirs), (theirs, second), (first, uuid4()), (uuid4(), second)):
        assert (await _merge(world, "one\n", base, after))[0] == 404
    says = {"entry": str(uuid4()), "text": "one\n", "base": str(first), "after": str(second)}
    assert (await world.host.ask("POST", "/internal/merge", json=says)).status_code == 404


async def test_a_write_that_can_not_be_read_is_let_go_and_stays_a_version(world: World) -> None:
    """Nothing can be made of it in the document, so the document goes on
    without it, and the file says what the document does once that is stored.
    The write is a version in the file's history all the same."""
    world.host.acts = False
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    assert await world.host.store(await world.room(), quiet=False) == 200  # or it could not be loaded again at all
    written = await world.write("one\ntwo\n")
    async with db.engine.begin() as connection:
        # What it was written over no longer measures what it says it did.
        damaged = await connection.execute(update(TextContent).where(col(TextContent.id) == first).values(size=99))
        assert damaged.rowcount == 1
    assert (await _merge(world, "one\n", first, written))[0] == 410

    world.host.acts = True
    await world.host.settle(name_room(world.entry, first))
    assert await _updates(world.entry) == []
    assert ada.text() == "one\n", "nothing could be made of it in what people have open"
    assert await world.text() == "one\n"
    async with db.session() as session:
        kept = await session.get(TextContent, written)
        assert kept is not None and kept.origin is Origin.WRITE


async def test_the_host_is_answered_while_the_workspace_is_held(world: World) -> None:
    """It may be asked for something by whoever holds it. Only a document that
    has yet to begin waits."""
    first = await world.create_file("one\n")
    _ = await _load(world.entry, first)
    async with db.session() as session:
        await limits.bound_the_hold(session)
        _ = await Positions.lock(session, world.workspace, get_backend().schema.stream)
        status, _ = await asyncio.wait_for(_load(world.entry, first), 2)
        assert status == 200


# -- a browser that can't reach the host --


async def test_a_browser_opens_what_is_stored_without_the_host(world: World) -> None:
    first = await world.create_file("one\n")
    world.host.is_away = True
    ada = await Browser(world).open()
    assert (ada.text(), ada.since, ada.is_live) == ("one\n", first, False)
    ada.type("two\n")
    await ada.save()
    bob = await Browser(world).open()
    assert bob.text() == "one\ntwo\n"
    bob.type("three\n")
    await bob.save()
    assert ada.text() == "one\ntwo\nthree\n", "by the event stream, and by asking"
    assert await world.text() == "one\ntwo\nthree\n"
    opened = await ada._open_stored()  # pyright: ignore[reportPrivateUsage]
    assert (opened.document, opened.version, opened.seed, len(opened.updates)) == (first, bob.since, "one\n", 2)

    world.host.is_away = False
    await world.host.settle(await world.room())
    opened = await ada._open_stored()  # pyright: ignore[reportPrivateUsage]
    assert opened.seed is None and len(opened.updates) == 1
    assert text_of(open_document(b64decode(opened.updates[0]))) == "one\ntwo\nthree\n"


async def test_a_file_says_which_document_it_has(world: World) -> None:
    first = await world.create_file("one\n")

    async def said() -> UUID | None:
        async with db.session() as session:
            [node] = await Workspaces().tree.nodes(session, world.workspace)
            return node.metadata.document

    assert await said() is None
    _ = await _load(world.entry, first)
    assert await said() == first
    world.streams_lag = True
    ada = await Browser(world).open()
    _ = await world.write("two\n")
    assert [event.document for event in ada.told] == [first]
    async with db.session() as session:
        replayed = await Workspaces().stream.since(session, world.workspace, 0)
    assert [one.event.document for one in replayed] == [None, first]


# -- who may be in a room --


async def test_whoever_may_do_less_or_more_than_before_is_taken_out_of_the_rooms(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The host goes by the token somebody joined with, and asks nobody again.
    The stream asks at every heartbeat."""
    document = await world.create_file("one\n")
    _ = await Browser(world).open()
    room, closed = name_room(world.entry, document), world.host.closed
    levels: list[Access | None] = ["write", "write", "read", "read", None]
    seen: list[int] = []

    async def reach(*_: object) -> Access | None:
        await world.backend.errands.wait_until_done()
        seen.append(len(closed))
        return levels.pop(0)

    monkeypatch.setattr(main, "reach_now", reach)
    quick = replace(world.backend, heartbeat_seconds=0.01)
    async with quick.registry.visit(world.workspace) as controller:
        opened = await controller.submit(
            lambda: main.initialize_within(quick, controller, world.user, InitializeRequest(outbox=[]))
        )
    stream = await main.stream_events(world.workspace, opened.token, quick)
    async for _ in stream.body_iterator:
        pass
    await quick.errands.wait_until_done()
    assert seen == [0, 0, 0, 1, 1]
    assert closed == [(room, world.user)] * 2


async def test_a_document_is_asked_for_by_name(world: World) -> None:
    """The file may have another by the time that it is read."""
    document = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.leave()
    world.host.acts = False
    ada.type("two\n")
    await ada.save()
    async with db.session() as session:
        assert await documents.read(session, Workspaces().text, world.entry, uuid4()) is None
        assert await documents.list_updates(session, world.entry, uuid4()) == []
        stored = await documents.read(session, Workspaces().text, world.entry, document)
    assert stored is not None and len(stored.updates) == 1


# -- only the host that loaded a document last stores it --


async def _as(loader: UUID, entry: UUID, name: UUID, says: dict[str, Any] | None = None) -> tuple[int, Any]:
    """Load the document as this host, or store what it says."""
    if says is None:
        answer = await STAND_IN.ask("GET", f"{entry}/{name}", params={"loader": str(loader)})
    else:
        answer = await STAND_IN.ask("PUT", f"{entry}/{name}", json=says | {"loader": str(loader)})
    return answer.status_code, answer.json()


async def _all_of(world: World) -> tuple[Any, ...]:
    """Everything a store may change."""
    row = await _row(world.entry)
    assert row is not None
    return row.state, row.revision, row.owed_since, await _updates(world.entry), await world.read()


async def test_a_host_that_another_has_loaded_after_stores_nothing(world: World) -> None:
    """A host dies with a store on its way that has a write in it. The next one
    loads the document, with the write still waiting, and will make it of the
    document itself. If the first one's store were taken then, the write would
    be in the document twice: in the state, and by the second host's hand."""
    world.host.acts = False
    first = await world.create_file("one\n")
    dead, alive = uuid4(), uuid4()
    assert (await _as(dead, world.entry, first))[0] == 200
    _ = await world.write("one\ntwo\n")
    [key] = await _updates(world.entry)
    assert [one["key"] for one in (await _as(alive, world.entry, first))[1]["updates"]] == [key]
    before = await _all_of(world)

    for quiet in (True, False):
        status, answer = await _as(dead, world.entry, first, _says("one\ntwo\n", 5, wrote=key, quiet=quiet))
        assert status == 412 and "detail" in answer, answer
        assert await _all_of(world) == before, "nothing at all is changed"

    status, answer = await _as(alive, world.entry, first, _says("one\ntwo\n", 5, wrote=key))
    assert status == 200 and answer["updates"] == [] and await _updates(world.entry) == []


async def test_a_host_that_loads_again_what_it_loaded_last_changes_nothing(world: World) -> None:
    first = await world.create_file("one\n")
    host = uuid4()
    for _ in range(2):
        assert (await _as(host, world.entry, first))[0] == 200
    assert (await _as(host, world.entry, first, _says("one\ntwo\n", 1)))[0] == 200
    assert (await _as(host, world.entry, first))[0] == 200
    assert (await _as(host, world.entry, first, _says("one\nthree\n", 2)))[0] == 200
    assert await world.text() == "one\nthree\n"


async def test_a_host_that_has_not_loaded_a_document_stores_nothing_of_it(world: World) -> None:
    """Not one that nobody has loaded either: a file's document begins with a
    save, too."""
    first = await world.create_file("one\n")
    world.host.is_away = True
    ada = Browser(world)
    world.tabs.append(ada)
    await ada._begin(first, first, "one\n")  # pyright: ignore[reportPrivateUsage]
    ada.type("two\n")
    await ada.save()
    before = await _all_of(world)
    host = uuid4()
    assert (await _as(host, world.entry, first, _says("forgotten\n", 1)))[0] == 412
    assert await _all_of(world) == before

    # Once it has loaded it, it does. And one that was turned away says that it has it, and stores again.
    other = uuid4()
    assert (await _as(host, world.entry, first))[0] == 200
    assert (await _as(other, world.entry, first))[0] == 200
    assert (await _as(host, world.entry, first, _says("one\ntwo\n", 1)))[0] == 412
    assert (await _as(host, world.entry, first))[0] == 200
    status, answer = await _as(host, world.entry, first, _says("one\ntwo\n", 1, absorbed=await _updates(world.entry)))
    assert status == 200 and answer["updates"] == []
    assert (await _as(other, world.entry, first, _says("one\nlate\n", 9)))[0] == 412


async def test_a_host_that_only_asks_what_waits_does_not_take_the_document(world: World) -> None:
    """A host asks what waits without saying which it is. It has that and a
    store on their way at once: were asking a claim, one that died could have
    it arrive after the next host loaded, and its late store would be taken."""
    world.host.acts = False
    first = await world.create_file("one\n")
    dead, alive = uuid4(), uuid4()
    assert (await _as(dead, world.entry, first))[0] == 200
    assert (await _as(alive, world.entry, first))[0] == 200
    _ = await world.write("one\ntwo\n")
    [key] = await _updates(world.entry)
    asked = await STAND_IN.ask("GET", f"{world.entry}/{first}")
    assert asked.status_code == 200 and [one["key"] for one in asked.json()["updates"]] == [key]
    before = await _all_of(world)
    assert (await _as(dead, world.entry, first, _says("one\ntwo\n", 5, wrote=key)))[0] == 412
    assert await _all_of(world) == before
    assert (await _as(alive, world.entry, first, _says("one\ntwo\n", 5, wrote=key)))[0] == 200


async def test_a_host_says_which_it_is_as_it_stores_or_is_not_heard(world: World) -> None:
    first = await world.create_file("one\n")
    _, says = (await _load(world.entry, first))[0], _says("one\n", 1)
    answer = await STAND_IN.ask("PUT", f"/internal/documents/{world.entry}/{first}", json=says)
    assert answer.status_code == 422
