"""What a write tells the keeper about its room, in the transaction that lands it.

A room's own store (`Write.shared`) moves the room's standing to the write
as the write commits. Left to the client's later `stored` note, a
settle arriving in between would find the file ahead of the room and carry
the room's own typing back into it. Through the transaction route, as a
client sends it; the standing is read from the keeper's table.
"""

import asyncio
import json
from base64 import b64encode
from typing import Any
from uuid import UUID

import pytest
from sqlalchemy import event
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from database.root import db
from wsfs import limits, main
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.controller import StreamItem
from wsfs.minted import mint
from wsfs.room_loss import text_in
from wsfs.rooms import Change, build_carry_update
from wsfs.stream import CommittedEvent

from .records import _student_in


async def _base(session: TestSession, entry: UUID) -> UUID | None:
    session.expire_all()
    room = (
        await session.exec(select(wsfs.Room).where(col(wsfs.Room.entry_id) == entry))
    ).first()
    return None if room is None else room.base


async def test_only_a_room_s_own_write_that_landed_moves_its_standing(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")

    shared_version, answer = await me.write(entry, first_version, "one\ntwo\n", shared=True)
    assert answer["rejected"] is False, answer
    assert await _base(test_session, entry) == shared_version

    # Kept as a draft: not the file's content, so the room does not stand at it.
    _, answer = await me.write(entry, shared_version, "one\ntwo\nthree\n", shared=True, draft=True)
    assert answer["draft"] is True, answer
    assert await _base(test_session, entry) == shared_version

    # Not the room's: somebody else wrote it, and the room has yet to hear.
    _, answer = await me.write(entry, shared_version, "one\ntwo\nfour\n")
    assert answer["rejected"] is False, answer
    assert await _base(test_session, entry) == shared_version

    # Refused: a lost race lands nothing.
    _, answer = await me.write(entry, first_version, "one\nfive\n", shared=True)
    assert answer["rejected"] is True, answer
    assert await _base(test_session, entry) == shared_version


async def test_a_room_that_has_not_been_given_a_write_does_not_write_over_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The service is away. One person's page closes with no room open, and
    what they typed goes into the file as text. The other's page, whose room
    never got it, stores the whole of its own document after it. That took the
    first one's lines out of the file, and moved the room's standing past
    them, so that nobody ever carried them in."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    keeper = get_backend().keeper
    entry, first_version = await me.create("main.py", "one\n")

    async def settle() -> str:
        answer = await test_client.post(f"{me.at}/rooms/{entry}", headers=[me.header])
        assert answer.status_code == 200, answer.text
        return text_in(await keeper.collaboration.document(str(entry)))

    assert await settle() == "one\n"
    outside, answer = await me.write(entry, first_version, "one\ntheirs\n")
    assert answer["rejected"] is False, answer

    _, answer = await me.write(entry, outside, "mine\none\n", shared=True)
    assert (answer["rejected"], answer.get("reason")) == (True, "content was already updated"), answer
    assert await _base(test_session, entry) == first_version

    # Once the room has it, the room writes the file as ever.
    assert await settle() == "one\ntheirs\n"
    _, answer = await me.write(entry, outside, "mine\none\ntheirs\n", shared=True)
    assert answer["rejected"] is False, answer


async def test_a_room_s_own_write_tells_the_keeper_what_its_document_held(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")
    told = get_backend().keeper._held_at  # pyright: ignore[reportPrivateUsage]

    second, answer = await me.write(
        entry, first_version, "one\ntwo\n", shared=True, room_state=b64encode(b"\x01\x07\x08").decode()
    )
    assert answer["rejected"] is False, answer
    assert told[str(entry)] == (str(second), b"\x01\x07\x08")

    # A hint nobody can read, or so long that reading it would hold everybody
    # up, refuses nothing, and leaves no older one standing.
    latest = second
    for n, unread in enumerate(("not base64!", b64encode(b"\xff" * 60_000).decode())):
        told[str(entry)] = (str(latest), b"\x01\x07\x08")
        latest, answer = await me.write(
            entry, latest, f"one\ntwo\n{n}\n", shared=True, room_state=unread
        )
        assert answer["rejected"] is False, answer
        assert str(entry) not in told


async def test_a_settle_with_nothing_to_do_reads_no_text(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Every client with the file open settles its room each time anybody
    saves, and nearly always finds it settled. One statement for who is
    asking, one for the version the file is at."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")
    statements: list[str] = []

    def count(connection: Any, cursor: Any, statement: str, *rest: Any) -> None:
        statements.append(statement)

    async def settle() -> UUID:
        statements.clear()
        event.listen(db.engine.sync_engine, "before_cursor_execute", count)
        try:
            answer = await test_client.post(
                f"/wsfs/workspaces/{test_workspace.id}/rooms/{entry}", headers=[test_student_header]
            )
        finally:
            event.remove(db.engine.sync_engine, "before_cursor_execute", count)
        assert answer.status_code == 200, answer.text
        return UUID(answer.json()["base"])

    assert await settle() == first_version
    stored, _ = await me.write(entry, first_version, "one\ntwo\n", shared=True)
    assert await settle() == stored
    assert len(statements) == 2, statements

    # Not the room's: this one has to be carried in.
    stranger_s, _ = await me.write(entry, stored, "one\ntwo\nthree\n")
    assert await settle() == stranger_s
    assert get_backend().keeper.is_known_to_stand_at(str(entry), str(stranger_s))


async def test_a_room_s_own_write_landed_by_initialize_moves_its_standing_too(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The client no longer sends `/rooms/{entry}/stored` after a store
    (tier A, A1): it cannot tell whether `/transactions` or a reconnect's
    Initialize landed its write, so Initialize notes the room's own writes
    as the transaction route does. A recognized replay is not noted again:
    the room stands at the newer write, not back at the replayed one."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")

    def shared_write(transaction: UUID, against: UUID, text: str) -> dict:
        return {
            "transaction": str(transaction),
            "op": "write",
            "id": str(entry),
            "content_version": str(against),
            "content": {"type": "text", "content": text},
            "shared": True,
        }

    from wsfs.minted import mint

    queued = mint()
    response = await test_client.post(
        f"{me.at}/initialize",
        headers=[me.header],
        json={"outbox": [shared_write(queued, first_version, "one\ntwo\n")]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["applied_transactions"] == [str(queued)]
    assert await _base(test_session, entry) == queued

    later, answer = await me.write(entry, queued, "one\ntwo\nthree\n", shared=True)
    assert answer["rejected"] is False, answer
    assert await _base(test_session, entry) == later

    # The same outbox again (a reconnect that never heard the answer): replayed, not re-noted.
    response = await test_client.post(
        f"{me.at}/initialize",
        headers=[me.header],
        json={"outbox": [shared_write(queued, first_version, "one\ntwo\n")]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["applied_transactions"] == [str(queued)]
    assert await _base(test_session, entry) == later


async def test_a_room_s_own_write_and_its_standing_land_together_or_not_at_all(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    """Written down after the write's commit, a standing that could not be
    left the write stored and the request failed: its retry was recognized as
    already done, so no stream ever heard of it, and the room stood behind."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "one\n")
    second_version, _ = await me.write(entry, first_version, "one\ntwo\n", shared=True)
    workspace, queue = test_workspace.id, asyncio.Queue[StreamItem]()
    registry = get_backend().registry
    _ = await registry.acquire_stream(workspace, queue)
    monkeypatch.setattr(limits, "LOCK_TIMEOUT", "200ms")
    write = {
        "op": "write",
        "transaction": str(mint()),
        "id": str(entry),
        "content_version": str(second_version),
        "content": {"type": "text", "content": "one\ntwo\nthree\n"},
        "shared": True,
    }

    async with db.session() as other:  # somebody is at the room's row, and does not let go
        await other.exec(select(wsfs.Room).where(col(wsfs.Room.entry_id) == entry).with_for_update())
        try:
            async with asyncio.timeout(2):
                _ = await me.submit(**write)
        except TimeoutError:
            pass
        await other.rollback()
    test_session.expire_all()
    is_stored = await test_session.get(wsfs.TextContent, UUID(write["transaction"])) is not None
    assert is_stored == (await _base(test_session, entry) == UUID(write["transaction"]))

    _, answer = await me.submit(**write)  # the client's retry
    assert answer["rejected"] is False, answer
    assert await _base(test_session, entry) == UUID(write["transaction"])
    heard = [queue.get_nowait() for _ in range(queue.qsize())]
    assert [str(one.event.transaction) for one in heard if isinstance(one, CommittedEvent)] == [write["transaction"]]
    await registry.release_stream(workspace, queue)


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

    remember_base = main.remember_base

    async def lose_the_answer(session: AsyncSession, entry: UUID, base: UUID | None) -> None:
        await remember_base(session, entry, base)
        commit = session.commit

        async def commit_unheard() -> None:
            await commit()
            raise limits.WorkspaceBusy("the connection was closed")

        monkeypatch.setattr(session, "commit", commit_unheard)

    write = {
        "op": "write",
        "transaction": str(mint()),
        "id": str(entry),
        "content_version": str(first_version),
        "content": {"type": "text", "content": "one\ntwo\n"},
        "shared": True,
    }
    with monkeypatch.context() as patch:
        patch.setattr(main, "remember_base", lose_the_answer)
        _ = await me.submit(**write)
    assert await _base(test_session, entry) == UUID(write["transaction"]), "it is stored"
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


async def test_a_settle_between_a_room_s_write_and_its_answer_carries_nothing(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    """The write can be read the moment it commits, before the request that
    made it goes on. A settle just then has to know already whose it is. Told
    after the commit, it carried the room's own line back into it, though
    somebody had typed over that line since."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    keeper = get_backend().keeper
    entry, first_version = await me.create("main.py", "one\n")
    room = str(entry)
    _ = await keeper.ensure(room)
    live = await keeper.collaboration.document(room)
    await keeper.collaboration.send(
        room, build_carry_update(live, Change(before="one\n", after="one\n2\n"))
    )
    settled: list[str | None] = []
    remember_base = main.remember_base

    async def settle_as_it_commits(session: AsyncSession, entry: UUID, base: UUID | None) -> None:
        await remember_base(session, entry, base)
        commit = session.commit

        async def commit_and_settle() -> None:
            await commit()
            settled.append(await keeper.ensure(room))

        monkeypatch.setattr(session, "commit", commit_and_settle)

    monkeypatch.setattr(main, "remember_base", settle_as_it_commits)
    stored, answer = await me.write(entry, first_version, "one\ntwo\n", shared=True)
    assert answer["rejected"] is False, answer
    assert settled == [str(stored)]
    assert text_in(await keeper.collaboration.document(room)) == "one\n2\n"


async def test_a_room_s_own_write_sent_again_leaves_the_room_where_it_stands(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The answer to a store was lost, so the browser sends it again; by then
    a program has written the file, and somebody is typing over what it wrote.
    Put back at the store, the room was sent the program's line a second time."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    keeper = get_backend().keeper
    entry, first_version = await me.create("main.py", "one\n")
    room = str(entry)

    async def settle() -> str:
        answer = await test_client.post(f"{me.at}/rooms/{entry}", headers=[me.header])
        assert answer.status_code == 200, answer.text
        return text_in(await keeper.collaboration.document(room))

    async def type_over(old: str, new: str) -> None:
        live = await keeper.collaboration.document(room)
        await keeper.collaboration.send(room, build_carry_update(live, Change(before=old, after=new)))

    assert await settle() == "one\n"
    await type_over("one\n", "one\ntwo\n")
    store = {
        "op": "write",
        "transaction": str(mint()),
        "id": room,
        "content_version": str(first_version),
        "content": {"type": "text", "content": "one\ntwo\n"},
        "shared": True,
    }
    _, answer = await me.submit(**store)
    assert answer["rejected"] is False, answer
    program_s, answer = await me.write(entry, UUID(store["transaction"]), "one\ntwo\nprint(1)\n")
    assert answer["rejected"] is False, answer
    assert await settle() == "one\ntwo\nprint(1)\n"
    await type_over("one\ntwo\nprint(1)\n", "one\ntwo\nprint(23)\n")

    _, answer = await me.submit(**store)
    assert answer["rejected"] is False, answer
    assert await settle() == "one\ntwo\nprint(23)\n"
    assert await _base(test_session, entry) == program_s
