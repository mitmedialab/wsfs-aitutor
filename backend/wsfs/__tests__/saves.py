"""A room's save (`contract.Save`), as a browser sends it: by the transaction
route and by Initialize, and what is answered.

What saves do to the file is in `protocol.py` and `lost_rooms.py`; here is who
may make one, what becomes of one that is refused, and what is told of it.
"""

import asyncio
import json
from base64 import b64decode, b64encode
from hashlib import sha256
from typing import Any
from uuid import UUID

import pytest
from pycrdt import Doc, Map
from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models

from wsfs import limits, main, service
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.controller import StreamItem
from wsfs.documents import CONTENT, open_document
from wsfs.minted import mint
from wsfs.stream import CommittedEvent

from .open_files import Browser, World, make_world
from .records import _Client, _student_in


def _sent(update: bytes) -> str:
    return b64encode(update).decode()


async def _open(client: TestClient, me: _Client, entry: UUID) -> tuple[Doc[Any], bytes, str]:
    """The document of a file just opened, what the backend has of it, and its name."""
    answer = (await client.post(f"{me.at}/documents/{entry}", json={}, headers=[me.header])).json()
    return open_document(b64decode(answer["update"])), b64decode(answer["state"]), answer["document"]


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


async def test_a_save_is_a_version_that_says_what_the_document_does(test_client: TestClient, me: _Client):
    entry, first = await me.create("main.py", "one\n")
    ada, state, name = await _open(test_client, me, entry)
    bo = open_document(ada.get_update())
    ada[CONTENT] += "Ada's\n"
    bo[CONTENT].insert(0, "Bo's\n")

    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(bo.get_update(state)))
    assert answer["rejected"] is False and answer["digest"] == sha256(b"Bo's\none\n").hexdigest()
    later, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(ada.get_update(state)))
    both = "Bo's\none\nAda's\n"
    assert answer["digest"] == sha256(both.encode()).hexdigest() != sha256(str(ada[CONTENT]).encode()).hexdigest()
    assert [await me.text_of(entry, one) for one in (first, version, later)] == ["one\n", "Bo's\none\n", both]

    # Nothing new in it: a version all the same, since the author's browser may name it.
    again, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(ada.get_update(state)))
    assert answer["rejected"] is False and await me.text_of(entry, again) == both


async def test_a_save_sent_again_is_done_once(test_client: TestClient, me: _Client):
    entry, _ = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    doc[CONTENT] += "two\n"
    save = {"op": "save", "transaction": str(mint()), "id": str(entry), "document": name, "update": _sent(doc.get_update(state))}
    for _ in range(2):
        _, answer = await me.submit(**save)
        assert answer["rejected"] is False
    answer = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": [save]})).json()
    assert answer["applied_transactions"] == [save["transaction"]]
    assert answer["entries"][0]["content_version"] == save["transaction"]


async def test_saves_that_waited_offline_are_applied_in_their_order(test_client: TestClient, me: _Client):
    entry, first = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    outbox: list[dict[str, str]] = []
    for line in ("two\n", "three\n"):
        doc[CONTENT] += line
        update = _sent(doc.get_update(state))
        outbox.append({"op": "save", "transaction": str(mint()), "id": str(entry), "document": name, "update": update})
        state = doc.get_state()
    _, answer = await me.write(entry, first, "a program's\none\n")
    assert answer["rejected"] is False
    answer = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": outbox})).json()
    assert answer["applied_transactions"] == [one["transaction"] for one in outbox]
    assert await me.text_of(entry, UUID(outbox[0]["transaction"])) == "a program's\none\ntwo\n"
    assert await me.text_of(entry, UUID(outbox[1]["transaction"])) == "a program's\none\ntwo\nthree\n"


async def test_a_write_made_from_less_than_the_save_it_follows_takes_nothing_out(test_client: TestClient, me: _Client):
    """A file is closed with its save waiting, and a program adds a line to
    what its author's browser shows. The save turns out to say more."""
    entry, first = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    doc[CONTENT] += "typed\n"
    shown = str(doc[CONTENT])
    _ = await me.write(entry, first, "a classmate's\none\n")
    saved, _ = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))

    def add_a_line(to: str) -> dict[str, str]:
        return {"made_from": sha256(to.encode()).hexdigest(), "text": to + "a program's\n"}

    _, answer = await me.write(entry, saved, **add_a_line(shown))
    assert answer["reason"] == "content was already updated", answer
    said = "a classmate's\none\ntyped\n"
    version, answer = await me.write(entry, saved, **add_a_line(said))
    assert answer["rejected"] is False and await me.text_of(entry, version) == said + "a program's\n"


async def test_a_save_with_a_gap_is_asked_for_the_rest_and_nothing_of_it_is_kept(test_client: TestClient, me: _Client):
    entry, first = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    doc[CONTENT] += "never arrived\n"
    after_it = doc.get_state()
    doc[CONTENT] += "two\n"
    update = _sent(doc.get_update(after_it))
    save = {"op": "save", "transaction": str(mint()), "id": str(entry), "document": name, "update": update}
    _, answer = await me.submit(**save)
    assert answer["reason"] == "this save builds on characters the server doesn't have"
    answer = (await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": [save]})).json()
    assert [one["reason"] for one in answer["rejected_transactions"]] == ["this save builds on characters the server doesn't have"]
    assert answer["entries"][0]["content_version"] == str(first)

    # The browser asks what there is, and sends all it has beyond that.
    _, has, _ = await _open(test_client, me, entry)
    assert has == state
    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert answer["rejected"] is False
    assert await me.text_of(entry, version) == "one\nnever arrived\ntwo\n"


async def test_what_is_no_update_is_refused_and_changes_nothing(test_client: TestClient, me: _Client):
    entry, first = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    # The last one ended the process.
    for nonsense in ("not base64!", _sent(b"nonsense"), "", "AQFNAAQBB2NvbnRlbnQCYYAA"):
        _, answer = await me.submit(op="save", id=str(entry), document=name, update=nonsense)
        assert answer["reason"] == "this save can't be read"
    doc[CONTENT] += "two\n"
    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert await me.text_of(entry, version) == "one\ntwo\n"


async def test_something_else_in_the_room_stops_nobody_s_typing(test_client: TestClient, me: _Client):
    """It is in the document of everybody there, and so in every save from then on."""
    entry, _ = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    doc[CONTENT].insert_embed(1, {"image": "x"})
    doc["x"] = Map({"k": 1})
    doc[CONTENT] += "two\n"
    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert answer["rejected"] is False and await me.text_of(entry, version) == "one\ntwo\n"

    # A write from outside is placed where it belongs, and whoever asks is told that the picture is gone.
    version, answer = await me.write(entry, version, "one\nwritten\ntwo\n")
    assert answer["rejected"] is False and await me.text_of(entry, version) == "one\nwritten\ntwo\n"
    there, _, _ = await _open(test_client, me, entry)
    doc.apply_update(there.get_update(doc.get_state()))
    doc[CONTENT] += "three\n"
    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert answer["rejected"] is False
    assert await me.text_of(entry, version) == str(doc[CONTENT]) == "one\nwritten\ntwo\nthree\n"


async def test_a_save_of_a_file_deleted_meanwhile_is_kept_in_its_author_s_history(test_client: TestClient, me: _Client):
    entry, first = await me.create("main.py", "one\n")
    doc, state, name = await _open(test_client, me, entry)
    versions = {f"{name}_version": str(first) for name in ("name", "parent", "deleted", "content")}
    _, answer = await me.submit(op="delete", id=str(entry), seen_versions=versions)
    assert answer["rejected"] is False, answer
    doc[CONTENT] += "two\n"
    save, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert answer["reason"] == "entry was deleted"
    assert await me.text_of(entry, save) == "one\ntwo\n"

    # Brought back, it says what it did, and takes the same save under another name.
    _, answer = await me.submit(op="undelete", id=str(entry))
    assert answer["rejected"] is False, answer
    version, answer = await me.submit(op="save", id=str(entry), document=name, update=_sent(doc.get_update(state)))
    assert answer["rejected"] is False and await me.text_of(entry, version) == "one\ntwo\n"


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


async def test_somebody_who_may_only_read_changes_nothing(
    test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace
):
    from wsfs.contract import Refusal, Rejection

    here: World = await make_world(test_session, test_student, test_workspace, "none")
    first = await here.create_file("one\n")
    reader = await Browser(here).open()
    reader.type("two\n")
    reader.capture()
    [save] = reader.disk.queue
    answer = await here.submit(save, writable=False)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.READ_ONLY
    assert await here.read() == (first, "one\n")
    assert await here.refused() == [(Refusal.READ_ONLY, "one\ntwo\n")]
    # Nor does the document that is kept in memory have it.
    assert (await Browser(here).open()).text() == "one\n"


async def test_a_file_nobody_has_opened_has_no_document(test_session: TestSession, me: _Client, test_client: TestClient):
    entry, first = await me.create("main.py", "one\n")
    _ = await me.write(entry, first, "two\n")
    pieces = select(wsfs.DocumentPiece).where(col(wsfs.DocumentPiece.entry_id) == entry)
    assert (await test_session.exec(pieces)).all() == []
    doc, _, _ = await _open(test_client, me, entry)
    assert str(doc[CONTENT]) == "two\n"
    for nonsense in ("%%%", "AQ=="):
        answer = await test_client.post(f"{me.at}/documents/{entry}", json={"state": nonsense}, headers=[me.header])
        assert answer.status_code == 422, answer.text
    assert len((await test_session.exec(pieces)).all()) == 1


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
