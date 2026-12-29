"""A save (`contract.Save`) is what one person's screen said, and is kept so.

RULE 1, first: whatever becomes of a save, its text reads back by its id as it
was sent, letter for letter, and a snapshot that names it finds it there. Then
what a save does to the file, who may make one, and what is told of it.
"""

import asyncio
import json
from base64 import b64encode
from dataclasses import replace
from typing import Any
from uuid import UUID

import pytest
from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models

from wsfs import limits, main, service
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.contract import (
    Acknowledgment,
    BinaryBody,
    Delete,
    Refusal,
    Rejection,
    Save,
    SeenVersions,
    TextBody,
    Undelete,
    Write,
)
from wsfs.controller import StreamItem
from wsfs.host import name_room
from wsfs.minted import mint
from wsfs.stream import CommittedEvent

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]
from .records import _Client, _student_in
from .stand_in_host import CONTENT, STAND_IN, build_seed, open_document


@pytest.fixture
async def me(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
) -> _Client:
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    return await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)


def _say(entry: UUID, document: UUID, since: UUID, text: str, update: bytes = b"\x00\x00", **more: Any) -> dict[str, Any]:
    return {
        "op": "save",
        "id": str(entry),
        "document": str(document),
        "content_version": str(since),
        "content": text,
        "update": b64encode(update).decode(),
        **more,
    }


ON_SCREEN = [
    "",
    "one\n",
    "no end to the last line",
    "\n\n  tabs\tand spaces  \n\n",
    "é🙂 \u200b\u2028 e\u0301 𝔘",
    "a\r\nb\rc\n",
    "x" * 200_000,
]
"""Texts of every kind. An editor has no "\\r", and if one ever did it would be kept."""


@pytest.fixture
def as_it_is_stored():
    """Nobody puts together what everybody typed: these saves are texts alone."""
    STAND_IN.acts = False


async def _check(me: _Client, entry: UUID, created: UUID, version: UUID, text: str) -> None:
    """The text reads back by its id, and through a snapshot that names it."""
    assert await me.text_of(entry, version) == text
    snapshot, answer = await me.snapshot(entry, created, version)
    assert answer["rejected"] is False, answer
    [named] = (await me.named_in(snapshot)).values()
    assert await me.text_of(entry, UUID(named["content_version"])) == text


@pytest.mark.usefixtures("as_it_is_stored")
@pytest.mark.parametrize("text", ON_SCREEN, ids=lambda text: ascii(text[:8]))
async def test_a_save_by_somebody_who_saw_the_newest_version_is_what_the_file_says_to_the_letter(me: _Client, text: str):
    entry, first = await me.create("main.py", "begun\n")
    version, answer = await me.submit(**_say(entry, first, first, text))
    assert answer == {"rejected": False, "draft": False}
    await _check(me, entry, first, version, text)
    assert await _newest(me, entry) == version


@pytest.mark.usefixtures("as_it_is_stored")
@pytest.mark.parametrize("text", ON_SCREEN, ids=lambda text: ascii(text[:8]))
async def test_a_save_by_somebody_behind_is_kept_beside_to_the_letter(me: _Client, text: str):
    entry, first = await me.create("main.py", "begun\n")
    newest, _ = await me.submit(**_say(entry, first, first, "begun\na classmate's\n"))
    version, answer = await me.submit(**_say(entry, first, first, text))
    assert answer == {"rejected": False, "draft": True}
    await _check(me, entry, first, version, text)
    assert await _newest(me, entry) == newest and await me.text_of(entry, newest) == "begun\na classmate's\n"


async def _newest(me: _Client, entry: UUID) -> UUID:
    answer = await me.client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": []})
    [version] = [one["content_version"] for one in answer.json()["entries"] if one["id"] == str(entry)]
    return UUID(version)


async def _delete(me: _Client, entry: UUID, first: UUID, newest: UUID) -> None:
    versions = {f"{name}_version": str(first) for name in ("name", "parent", "deleted")} | {"content_version": str(newest)}
    _, answer = await me.submit(op="delete", id=str(entry), seen_versions=versions)
    assert answer["rejected"] is False, answer


REFUSED = [
    Refusal.OTHER_DOCUMENT,
    Refusal.NOT_AN_UPDATE,
    Refusal.ENTRY_DELETED,
    Refusal.ENTRY_UNKNOWN,
    Refusal.UNREADABLE,
]


@pytest.mark.parametrize("why", REFUSED)
@pytest.mark.parametrize("text", ["typed é🙂\n", ""], ids=["typed", "nothing"])
async def test_a_save_that_is_refused_is_kept_to_the_letter(
    me: _Client, test_session: TestSession, why: str, text: str
):
    entry, first = await me.create("main.py", "begun\n")
    made = entry
    save = _say(entry, first, first, text)
    if why == Refusal.OTHER_DOCUMENT:
        save["document"] = str(mint())
    elif why == Refusal.NOT_AN_UPDATE:
        save["update"] = "not base64!"
    elif why == Refusal.ENTRY_DELETED:
        await _delete(me, entry, first, first)
    elif why == Refusal.ENTRY_UNKNOWN:
        save["id"] = str(entry := mint())
    elif why == Refusal.UNREADABLE:
        [row] = await test_session.exec(select(wsfs.TextContent))
        row.size += 1
        await test_session.commit()
    version, answer = await me.submit(**save)
    assert (answer["rejected"], answer["reason"]) == (True, why)
    # Read as of a snapshot taken since, of the file that is here: one can't name a file that isn't.
    since, answer = await me.snapshot(made, first, first)
    assert answer["rejected"] is False, answer
    assert await me.text_of(entry, version, since) == text


async def test_a_save_by_somebody_who_may_only_read_is_kept_and_changes_nothing(world: World):
    first = await world.create_file("one\n")
    reader = await Browser(world, writable=False).open()
    reader.type("two\n")
    save = reader.capture()
    answer = await world.submit(save, writable=False)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.READ_ONLY
    assert await world.read() == (first, "one\n")
    assert await world.beside() == [(Refusal.READ_ONLY, "one\ntwo\n")]
    await world.check_what_was_sent()
    assert await world.room_text() == "one\n"


async def test_a_save_of_a_file_that_became_bytes_is_kept(world: World):
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    student.close()
    student.type("typed\n")
    await _write_bytes(world)
    answer = await world.submit(student.capture())
    assert isinstance(answer, Rejection) and answer.reason == Refusal.NOT_TEXT
    await world.check_what_was_sent()


async def _write_bytes(world: World) -> None:
    class _HoldsAll:
        async def holds(self, digest: str) -> bool:
            return True

    version, _ = await world.read()
    body = BinaryBody(hash="0" * 64, size=3, mime="image/png")
    held, world.backend = world.backend, replace(world.backend, blobs=_HoldsAll())  # pyright: ignore[reportArgumentType]
    answer = await world.submit(Write(transaction=mint(), id=world.entry, content_version=version, content=body))
    assert isinstance(answer, Acknowledgment), answer
    world.backend = held


async def test_many_saves_in_a_row_beside_the_file_each_read_back(me: _Client):
    """Each goes on from the one before, which its author's screen had and the
    file never did."""
    entry, first = await me.create("main.py", "begun\n")
    _ = await me.submit(**_say(entry, first, first, "begun\na classmate's\n"))
    since, texts, said = first, dict[UUID, str](), "begun\n"
    for n in range(12):
        said = f"{said}line {n} é🙂\n" if n % 4 else said.replace("begun\n", "") + "🙂"
        since, answer = await me.submit(**_say(entry, first, since, said))
        assert answer["draft"] is True, answer
        texts[since] = said
    assert {version: await me.text_of(entry, version) for version in texts} == texts


async def test_a_save_sent_again_is_done_once(me: _Client, test_client: TestClient, test_session: TestSession):
    """Beside the file too: by then its author may have seen the newest
    version, and it must not become what the file says."""
    entry, first = await me.create("main.py", "one\n")
    STAND_IN.acts = False  # these saves are texts alone, and the host would say that they aren't in the document
    for since, text in ((first, "one\ntwo\n"), (first, "one\n2\n")):  # the second is behind
        save = _say(entry, first, since, text, transaction=str(mint()), update=b"\x00\x00")
        _, answer = await me.submit(**save)
        for _ in range(2):
            _, again = await me.submit(**save)
            assert again == answer
        reply = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": [save]})).json()
        assert reply["applied_transactions"] == [save["transaction"]]
        assert reply["beside_transactions"] == ([save["transaction"]] if answer.get("draft") else [])
        assert await me.text_of(entry, UUID(save["transaction"])) == text
    assert len((await test_session.exec(select(wsfs.TextContent))).all()) == 2
    assert len((await test_session.exec(select(wsfs.RefusedText))).all()) == 1


async def test_saves_that_waited_offline_are_each_kept_in_their_order(me: _Client, test_client: TestClient):
    """The first is behind what a program wrote meanwhile, and so are all that
    go on from it. What everybody typed is put together all the same."""
    entry, first = await me.create("main.py", "one\n")
    opened = (await test_client.post(f"{me.at}/documents/{entry}", headers=[me.header])).json()
    assert (opened["document"], opened["seed"]) == (str(first), "one\n")
    doc = open_document(build_seed(first, "one\n"))
    outbox: list[dict[str, Any]] = []
    since = first
    for line in ("two\n", "three\n"):
        before = doc.get_state()
        doc[CONTENT] += line
        transaction = mint()
        outbox.append(_say(entry, first, since, str(doc[CONTENT]), doc.get_update(before), transaction=str(transaction)))
        since = transaction
    _, answer = await me.write(entry, first, "a program's\none\n")
    assert answer["rejected"] is False
    answer = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": outbox})).json()
    assert answer["applied_transactions"] == [one["transaction"] for one in outbox]
    assert answer["beside_transactions"] == answer["applied_transactions"]
    for one in outbox:
        assert await me.text_of(entry, UUID(one["transaction"])) == one["content"]
    await get_backend().errands.wait_until_done()
    assert await me.text_of(entry, await _newest(me, entry)) == "a program's\none\ntwo\nthree\n"


async def test_a_file_deleted_meanwhile_comes_back_with_what_was_saved_since(world: World):
    first = await world.create_file("one\n")
    student = await Browser(world).open()
    student.type("two\n")
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    assert isinstance(await world.submit(Delete(transaction=mint(), id=world.entry, seen_versions=seen)), Acknowledgment)
    save = student.capture()
    answer = await world.submit(save)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ENTRY_DELETED
    assert await world.read_version(save.transaction) == "one\ntwo\n"

    world.host.pulls.clear()
    assert isinstance(await world.submit(Undelete(transaction=mint(), id=world.entry)), Acknowledgment)
    assert world.host.pulls == [name_room(world.entry, first)]
    await student.reconnect()
    student.sync()
    await world.rest()
    assert await world.text() == "one\ntwo\n"


@pytest.mark.parametrize("comes_back", [True, False], ids=["its page stays", "its page is gone"])
async def test_what_is_typed_in_a_deleted_file_is_in_it_once_it_is_back(world: World, comes_back: bool):
    """Its save is refused, and the host may have been away for all of it."""
    first = await world.create_file("one\n")
    student = await Browser(world).open()
    world.host.is_away = True
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    assert isinstance(await world.submit(Delete(transaction=mint(), id=world.entry, seen_versions=seen)), Acknowledgment)
    student.type("two\n")
    save = student.capture()
    for _ in range(2):
        answer = await world.submit(save)
        assert isinstance(answer, Rejection) and answer.reason == Refusal.ENTRY_DELETED
    if not comes_back:
        student.close()
    world.host.restart()
    world.host.is_away = False
    assert isinstance(await world.submit(Undelete(transaction=mint(), id=world.entry)), Acknowledgment)
    assert await world.text() == "one\ntwo\n" == await world.room_text()


async def test_a_deleted_file_s_first_save_begins_its_document(world: World):
    """Nobody but its author had opened it, and the host never heard of it."""
    first = await world.create_file("one\n")
    seen = SeenVersions(name_version=first, parent_version=first, deleted_version=first, content_version=first)
    assert isinstance(await world.submit(Delete(transaction=mint(), id=world.entry, seen_versions=seen)), Acknowledgment)
    doc = open_document(build_seed(first, "one\n"))
    before = doc.get_state()
    doc[CONTENT] += "two\n"
    update = b64encode(doc.get_update(before)).decode()
    save = Save(transaction=mint(), id=world.entry, document=first, content_version=first, content="one\ntwo\n", update=update)
    answer = await world.submit(save)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ENTRY_DELETED
    assert isinstance(await world.submit(Undelete(transaction=mint(), id=world.entry)), Acknowledgment)
    assert await world.text() == "one\ntwo\n"


@pytest.mark.parametrize("update", ["é", "AB", "A" * (service.LONGEST_UPDATE + 4)], ids=["not ASCII", "cut off", "far too long"])
async def test_an_update_that_can_t_be_kept_is_refused_and_the_text_is_not_lost(world: World, update: str):
    first = await world.create_file("one\n")
    _ = await Browser(world).open()
    save = Save(transaction=mint(), id=world.entry, document=first, content_version=first, content="two\n", update=update)
    answer = await world.submit(save)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.NOT_AN_UPDATE
    assert await world.read_version(save.transaction) == "two\n"
    assert await world.text() == "one\n"


async def test_the_host_comes_for_what_it_may_not_have(world: World):
    """And is told of what it has already: whether its author's page knew all
    that the file said, the page can't say."""
    first = await world.create_file("one\n")
    room = name_room(world.entry, first)
    student, behind = await Browser(world).open(), await Browser(world).open()
    student.type("two\n")
    student.sync()
    await student.save()
    assert world.host.pulls == [room]
    student.type("three\n")
    student.leave()
    await student.save()
    assert world.host.pulls == [room] * 2
    behind.since = first
    behind.has_unsent = False
    behind.type("four\n")
    save = behind.capture()
    answer = await world.submit(save)
    assert isinstance(answer, Acknowledgment) and answer.draft
    assert world.host.pulls == [room] * 3, "whoever is behind is put together with the rest at once"


async def test_a_page_that_only_heard_of_the_newest_version_takes_nothing_out_of_the_file(world: World):
    """Its connection to the host has stalled, and the event stream goes on. Its
    person typed nothing, and runs the file: what the page saves names the
    newest version, says that the host has everything, and lacks the words."""
    _ = await world.create_file("a")
    author, onlooker = await Browser(world).open(), await Browser(world).open()
    world.streams_lag = True
    author.type(" theirs")
    author.sync()
    await author.save()
    await world.rest()
    onlooker.told.clear()
    onlooker.since = await world.content_version()
    save = onlooker.capture()
    assert (save.content, save.update) == ("a", "AAA=")
    answer = await world.submit(save)
    assert isinstance(answer, Acknowledgment) and not answer.draft
    assert await world.text() == "a theirs" == await world.room_text()
    assert await world.read_version(save.transaction) == "a"


async def test_a_save_needs_no_host(world: World):
    """It is stored, and the host has it once it is back."""
    _ = await world.create_file("one\n")
    student = await Browser(world).open()
    world.host.is_away = True
    student.type("two\n")
    await student.save()
    assert await world.text() == "one\ntwo\n"
    world.host.restart()
    world.host.is_away = False
    assert await world.room_text() == "one\ntwo\n"


async def test_what_is_told_of_a_save(world: World):
    """One that became what the file says is told to everybody, with the file's
    document. One beside it is nobody else's business."""
    first = await world.create_file("one\n")
    student, classmate = await Browser(world).open(), await Browser(world).open()
    world.streams_lag = True
    student.type("two\n")
    student.leave()
    classmate.leave()
    await student.save()
    classmate.type("three\n")
    world.host.acts = False
    await classmate.save()
    [event] = student.told
    assert (event.type, event.document, event.value) == ("write", first, None)
    assert event.transaction in world.sent


async def test_a_file_that_everybody_makes_again_is_made_once(test_client: TestClient, me: _Client):
    """As each page does that has it open, when a backup from before it was made
    is put back (`createAgain` in the frontend): under its own id."""
    entry, first = await me.create("main.py", "mine\n")
    content = {"type": "text", "content": "theirs\n"}
    _, answer = await me.submit(op="create", id=str(entry), type="file", name="main.py", content=content)
    assert answer["rejected"] is True and answer["reason"] == "that id is already in use"
    answer = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": []})).json()
    assert [(one["name"], one["content_version"]) for one in answer["entries"]] == [("main.py", str(first))]
    assert await me.text_of(entry, first) == "mine\n"


async def test_a_write_or_a_save_that_goes_on_from_one_kept_beside_is_behind_too(me: _Client):
    """Not mistaken: a browser told that the version is unknown throws away what
    it has."""
    entry, first = await me.create("main.py", "one\n")
    _ = await me.submit(**_say(entry, first, first, "a classmate's\n"))
    beside, answer = await me.submit(**_say(entry, first, first, "mine\n"))
    assert answer["draft"] is True
    _, answer = await me.write(entry, beside, "mine, and a program's\n")
    assert answer["reason"] == Refusal.ALREADY_WRITTEN
    _, answer = await me.write(entry, mint(), "of nothing\n")
    assert answer["reason"] == Refusal.UNKNOWN_VERSION
    later, answer = await me.submit(**_say(entry, first, beside, "mine\nmore\n"))
    assert answer["draft"] is True and await me.text_of(entry, later) == "mine\nmore\n"


@pytest.mark.parametrize("comes_back_by", ["the write again", "initialize", "a classmate's write"])
async def test_a_write_whose_commit_got_no_answer_is_told_to_everybody(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
    comes_back_by: str,
):
    """The connection to the database drops with the commit made and its answer
    on the way. The browser's second request was recognized and told nobody: a
    classmate's page stayed at the version before, and its own saves were
    refused, until somebody else changed something. And that told them of the
    later change only."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")
    workspace, queue, backend = test_workspace.id, asyncio.Queue[StreamItem](), get_backend()
    async with backend.database.session() as session:
        after = (await backend.schema.stream.since(session, workspace, 0))[-1].position
    _ = await backend.registry.acquire_stream(workspace, queue)
    commits = list[UUID]()
    monkeypatch.setattr(
        backend.registry.live(workspace), "_commit_listener", lambda workspace, _: commits.append(workspace)
    )

    async def may_stay() -> bool:
        return True

    async def hear() -> list[str]:
        """What a classmate's page is told, up to the next heartbeat."""
        heard = list[str]()
        async for chunk in main.follow(backend, workspace, after, queue, may_stay):
            if chunk == main.HEARTBEAT:
                return heard
            heard.append(json.loads(chunk.removeprefix("data: "))["transaction"])
        return heard

    async def follow_live() -> list[str]:
        """As `hear`, by a stream that was open before any of it."""
        since = type(backend.schema.stream).since
        looks = 0

        async def nothing_yet(stream: Any, *asked: Any) -> list[CommittedEvent]:
            nonlocal looks
            looks += 1
            return [] if looks == 1 else await since(stream, *asked)

        with monkeypatch.context() as patch:
            patch.setattr(type(backend.schema.stream), "since", nothing_yet)
            return await hear()

    async def commit_unheard(submission: service.Submission) -> None:
        await submission.session.commit()
        raise limits.WorkspaceBusy("the connection was closed")

    write = {
        "op": "write",
        "transaction": str(mint()),
        "id": str(entry),
        "content_version": str(first_version),
        "content": {"type": "text", "content": "one\ntwo\n"},
    }
    with monkeypatch.context() as patch:
        patch.setattr(service.Submission, "commit", commit_unheard)
        _ = await me.submit(**write)
    assert await test_session.get(wsfs.TextContent, UUID(write["transaction"])) is not None, "it is stored"
    assert queue.empty() and not commits

    told = [write["transaction"]]
    if comes_back_by == "the write again":
        _, answer = await me.submit(**write)
        assert answer["rejected"] is False, answer
    elif comes_back_by == "initialize":
        response = await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": [write]})
        assert response.json()["applied_transactions"] == told
    else:
        later, answer = await me.write(entry, UUID(write["transaction"]), "one\ntwo\nthree\n")
        assert answer["rejected"] is False, answer
        told.append(str(later))
    assert commits == [workspace]
    assert await follow_live() == told

    # Asked once more, those who have it are told nothing.
    async with backend.database.session() as session:
        after = (await backend.schema.stream.since(session, workspace, 0))[-1].position
    _, answer = await me.submit(**write)
    assert answer["rejected"] is False, answer
    assert await hear() == []
    await backend.registry.release_stream(workspace, queue)


# -- where a version came from --

STATED = ["typing", "run", "question", "leaving", "rescue", "write", "restore"]
"""What a browser may say of its own (`contract.StatedOrigin`)."""

THE_SERVERS = ["tutor", "program", "merge"]


async def _origins(me: _Client, entry: UUID) -> dict[str, str | None]:
    """Where History says each version came from, by its transaction."""
    answer = await me.client.get(f"{me.at}/entries/{entry}/history", headers=[me.header])
    assert answer.status_code == 200, answer.text
    return {one["transaction"]: one["origin"] for one in answer.json()["versions"]}


async def _kept(entry: UUID) -> dict[UUID, wsfs.Origin | None]:
    """Where each text kept beside the file, or refused, says it came from."""
    async with get_backend().database.reading() as session:
        rows = await session.exec(select(wsfs.RefusedText).where(col(wsfs.RefusedText.entry_id) == entry))
        return {row.transaction: row.origin for row in rows}


@pytest.mark.usefixtures("as_it_is_stored")
@pytest.mark.parametrize("origin", STATED)
async def test_a_save_and_a_write_say_where_they_came_from_whatever_becomes_of_them(me: _Client, origin: str):
    entry, first = await me.create("main.py", "begun\n")
    written, answer = await me.write(entry, first, "a write\n", origin=origin)
    assert answer["rejected"] is False, answer
    refused, answer = await me.write(entry, first, "a write by somebody behind\n", origin=origin)
    assert answer["rejected"] is True, answer
    draft, answer = await me.write(entry, written, "a draft\n", draft=True, origin=origin)
    assert answer.get("draft") is True, answer
    applied, answer = await me.submit(**_say(entry, written, written, "a save\n", origin=origin))
    assert answer == {"rejected": False, "draft": False}
    beside, answer = await me.submit(**_say(entry, written, written, "a save by somebody behind\n", origin=origin))
    assert answer == {"rejected": False, "draft": True}

    # A new file is a write of the whole of it. Their own save kept beside is in their history too.
    assert await _origins(me, entry) == {
        str(beside): origin, str(applied): origin, str(draft): origin, str(refused): origin, str(written): origin,
        str(first): "write",
    }  # fmt: skip
    assert await _kept(entry) == {one: wsfs.Origin(origin) for one in (beside, refused, draft)}


@pytest.mark.usefixtures("as_it_is_stored")
async def test_a_browser_that_does_not_say_is_typing_when_it_saves_and_writing_when_it_writes(me: _Client):
    entry, first = await me.create("main.py", "begun\n")
    written, _ = await me.write(entry, first, "a write\n")
    saved, _ = await me.submit(**_say(entry, written, written, "a save\n"))
    beside, _ = await me.submit(**_say(entry, written, written, "another\n"))
    assert await _origins(me, entry) == {
        str(beside): "typing", str(saved): "typing", str(written): "write", str(first): "write"
    }
    assert await _kept(entry) == {beside: wsfs.Origin.TYPING}


async def test_a_save_of_what_others_typed_says_so_and_is_its_sender_s_all_the_same(me: _Client, test_student: TestStudent):
    """A page saves what the document had and the file lacked when the host and
    whoever typed it are gone. It is what that page showed, so it is that
    person's version, and `rescue` says that they need not have typed it."""
    entry, first = await me.create("main.py", "begun\n")
    saved, answer = await me.submit(**_say(entry, first, first, "begun\na classmate's\n", origin="rescue"))
    assert answer == {"rejected": False, "draft": False}
    assert (await _origins(me, entry))[str(saved)] == "rescue"
    async with get_backend().database.reading() as session:
        row = await session.get_one(wsfs.TextContent, saved)
    assert row.origin is wsfs.Origin.RESCUE and row.user_id == test_student.id


@pytest.mark.parametrize("origin", THE_SERVERS + ["anything else"])
async def test_no_browser_says_what_is_the_servers_to_say(me: _Client, origin: str):
    """Not a request at all (422): nothing of it is judged, and nothing kept."""
    entry, first = await me.create("main.py", "begun\n")
    write = {"op": "write", "id": str(entry), "content_version": str(first), "content": {"type": "text", "content": "x"}}
    for request in (_say(entry, first, first, "mine\n"), write, write | {"draft": True}):
        body = {"transaction": str(mint()), **request, "origin": origin}
        for path, sent in (("transactions", body), ("initialize", {"outbox": [body]})):
            answer = await me.client.post(f"{me.at}/{path}", headers=[me.header], json=sent)
            assert answer.status_code == 422, answer.text
    assert await _origins(me, entry) == {str(first): "write"} and await _kept(entry) == {}


async def test_somebody_alone_whom_the_host_overtook_has_their_name_on_what_they_typed(world: World):
    """They stop typing, and the host makes a version of it before their own
    save arrives. Theirs names the version before, and says to the letter what
    the file says: it is their version, and not kept beside."""
    first = await world.create_file("one\n")
    world.streams_lag = True
    student = await Browser(world).open()
    student.type("two\n")
    student.sync()
    await world.rest()
    merged, text = await world.read()
    assert text == "one\ntwo\n" and merged != first

    save = student.capture().model_copy(update={"origin": wsfs.Origin.RUN})
    assert save.content_version == first
    for _ in range(2):  # and sent again, it is done once
        answer = await world.submit(save)
        assert isinstance(answer, Acknowledgment) and not answer.draft
    assert await world.read() == (save.transaction, "one\ntwo\n") and await world.beside() == []
    async with get_backend().database.reading() as session:
        rows = (await session.exec(select(wsfs.TextContent).order_by(col(wsfs.TextContent.position)))).all()
    assert [(row.user_id, row.origin) for row in rows[1:]] == [(None, wsfs.Origin.MERGE), (world.user, wsfs.Origin.RUN)]
    await world.rest()
    assert (await world.read())[0] == save.transaction, "the host has nothing to add"

    # Anything else than the file's text is behind, as it always was.
    late = Save(transaction=mint(), id=world.entry, document=first, content_version=first, content="one\n", update="AAA=")
    answer = await world.submit(late)
    assert isinstance(answer, Acknowledgment) and answer.draft
    # And while a write waits for the host, so is the file's own text.
    world.host.merges = False
    written = await world.write("one\ntwo\nthree\n")
    same = late.model_copy(update={"transaction": mint(), "content": "one\ntwo\nthree\n"})
    answer = await world.submit(same)
    assert isinstance(answer, Acknowledgment) and answer.draft and (await world.read())[0] == written


async def test_a_save_kept_beside_reads_back_to_its_author_whoever_else_saves_under_its_id(
    world: World, test_session: TestSession
):
    """A save kept beside the file is read back by its id, and a snapshot names
    it by that. A classmate's save under the same id is their save, and the
    file's if it is right. It is not what the id says to the first."""
    from database.models.user import User

    classmate = (await User(email=f"classmate-{mint().hex}@example.edu").create(test_session)).id
    first = await world.create_file("one\n")
    _ = await Browser(world).open()
    world.host.acts = False
    second = await world.write("one\ntwo\n")
    mine = Save(transaction=mint(), id=world.entry, document=first, content_version=first, content="mine\n", update="AAA=")
    answer = await world.submit(mine)
    assert isinstance(answer, Acknowledgment) and answer.draft

    forged = mine.model_copy(update={"content_version": second, "content": "theirs\n"})
    world.host.acts = True
    await world.host.settle(await world.room())  # no write waits, and a save that names the newest is the file's
    for _ in range(2):
        answer = await world.submit(forged, user=classmate)
        assert isinstance(answer, Acknowledgment) and not answer.draft, answer
        assert await world.read_version(mine.transaction) == "mine\n"
        assert await world.read_version(mine.transaction, user=classmate) == "theirs\n"
    # The first one's own, sent again, can't be the file's under that id now. It is kept, as it was.
    answer = await world.submit(mine)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await world.read_version(mine.transaction) == "mine\n"
