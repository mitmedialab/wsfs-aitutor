"""A restart of Postgres costs a request nothing, or a 503 the client retries.

Every route is behind the same handler, so a few stand for all of them.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlmodel.ext.asyncio.session import AsyncSession

from conftest import TestClient, TestSession, TestStudentHeader, TestWorkspace
from database.away import DatabaseAway, InternalClientError, is_away
from database.config import CustomConfig
from database.root import Database, db
from routes.__tests__.filesystems import tables
from wsfs import main as wsfs_main
from wsfs.minted import mint

NOBODY_THERE = CustomConfig("tutor", "tutor", "localhost:1", "tutor")


@asynccontextmanager
async def a_pool() -> AsyncIterator[Database]:
    """The app's own kind of pool, on the tests' database, which `db` is not."""
    database = Database()
    database.connect()
    try:
        yield database
    finally:
        await database.disconnect()


async def test_connections_postgres_closed_while_idle_fail_no_request(test_session: TestSession):
    async with a_pool() as database:
        idle = [database.sessionmaker() for _ in range(5)]
        pids = [(await session.execute(text("SELECT pg_backend_pid()"))).scalar_one() for session in idle]
        for session in idle:
            await session.close()

        # As a restart does it: every connection at once, from the other end.
        await test_session.execute(text("SELECT pg_terminate_backend(pid, 5000) FROM unnest(:pids ::int[]) pid"), {"pids": pids})

        for _ in range(8):
            async with database.session() as session:
                assert (await session.execute(text("SELECT 1"))).scalar_one() == 1


async def test_a_database_that_refuses_the_connection_is_away():
    database = Database()
    database.connect(NOBODY_THERE)
    with pytest.raises(DatabaseAway):
        async with database.session() as session:
            await session.execute(text("SELECT 1"))


def test_the_moment_between_postgres_s_goodbye_and_the_socket_closing_is_away():
    """And no other misuse of a connection."""
    says = "cannot switch to state 15; another operation ({}) is in progress"
    assert is_away(InternalClientError(says.format(2)))
    assert not is_away(InternalClientError(says.format(11)))


@pytest.fixture
def refused(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """`db`, with nobody at the other end."""
    down = Database()
    down.connect(NOBODY_THERE, null_pool=True)
    monkeypatch.setattr(db, "sessionmaker", down.sessionmaker)
    monkeypatch.setattr(db, "sessionmaker_no_expire", down.sessionmaker_no_expire)
    yield


async def test_a_request_is_told_to_come_back_while_the_database_is_down(
    test_session: TestSession,
    test_client: TestClient,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    refused: None,
):
    at, me = f"/wsfs/workspaces/{test_workspace.id}", [test_student_header]
    create = {
        "op": "create",
        "transaction": str(mint()),
        "id": str(uuid4()),
        "type": "file",
        "name": "main.py",
        "content": {"type": "text", "content": ""},
    }
    for answer in [
        await test_client.post(f"{at}/transactions", json=create, headers=me),
        await test_client.post(f"{at}/initialize", json={"outbox": []}, headers=me),
        await test_client.get(f"{at}/entries/{uuid4()}/content", headers=me),
        await test_client.get("/workspace/default", params={"slug_or_activity_id": "week-1"}, headers=me),
    ]:
        assert answer.status_code == 503, (answer.request.url, answer.text)
        assert int(answer.headers["retry-after"]) > 0


async def test_a_connection_lost_in_the_middle_of_a_read_is_told_to_come_back(
    test_session: TestSession,
    test_client: TestClient,
    test_student: object,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    from wsfs.__tests__.records import _student_in  # pyright: ignore[reportPrivateUsage]

    await tables(test_session)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)  # pyright: ignore[reportArgumentType]
    entry, _ = await me.create("main.py", "x = 1\n")
    url = f"{me.at}/entries/{entry}/content"
    real = wsfs_main.resolve_content

    async def lose_it_first(schema: object, session: AsyncSession, *args: object, **more: object):
        await session.execute(text("SELECT pg_terminate_backend(pg_backend_pid())"))
        return await real(schema, session, *args, **more)  # pyright: ignore[reportArgumentType]

    monkeypatch.setattr(wsfs_main, "resolve_content", lose_it_first)
    answer = await test_client.get(url, headers=[me.header])
    assert answer.status_code == 503, answer.text
    assert "retry-after" in answer.headers

    monkeypatch.undo()
    answer = await test_client.get(url, headers=[me.header])
    assert answer.status_code == 200 and answer.json()["content"] == "x = 1\n"
