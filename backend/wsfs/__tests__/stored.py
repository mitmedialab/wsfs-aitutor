"""What a write tells the keeper about its room, in the request that lands it.

A room's own store (`Write.shared`) moves the room's standing to the write
before the answer goes back. Left to the client's later `stored` note, a
settle arriving in between would find the file ahead of the room and carry
the room's own typing back into it. Through the transaction route, as a
client sends it; the standing is read from the keeper's table.
"""

from uuid import UUID

from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs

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
