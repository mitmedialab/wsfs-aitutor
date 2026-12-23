"""The app's pool of connections, on the tests' database."""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy import event, text
from sqlmodel.ext.asyncio.session import AsyncSession

from database.__tests__.away import a_pool
from database.root import CAPACITY, Database


async def _use_at_once(database: Database, count: int) -> None:
    sessions = [database.sessionmaker() for _ in range(count)]
    for session in sessions:
        _ = await session.execute(text("SELECT 1"))
    for session in sessions:
        await session.close()


async def test_a_second_burst_opens_no_connection():
    """Ten were kept, so a class typing had most of its requests open a
    connection and close it again."""
    async with a_pool() as database:
        opened: list[Any] = []
        event.listen(database.engine.sync_engine, "connect", lambda connection, _: opened.append(connection))
        await _use_at_once(database, 20)
        await _use_at_once(database, 20)
        assert len(opened) == 20


async def test_the_pool_says_how_much_of_it_is_in_use():
    async with a_pool() as database:
        await _use_at_once(database, 3)
        async with database.session() as session:
            _ = await session.execute(text("SELECT 1"))
            assert database.pool_status() == f"1 in use, 3 open, {CAPACITY} at most"


def test_a_pool_the_admission_gate_is_not_sized_for_is_refused():
    with pytest.raises(ValueError, match="CAPACITY"):
        Database().connect(pool_size=CAPACITY + 1)


async def test_reading_one_thing_opens_no_transaction():
    """Its BEGIN and ROLLBACK are two of a session's three round trips."""
    began = text("SELECT transaction_timestamp()")

    async def begins_once(session: AsyncSession) -> bool:
        return (await session.execute(began)).scalar_one() == (await session.execute(began)).scalar_one()

    async with a_pool() as database:
        async with database.session() as session:
            assert await begins_once(session)
        async with database.reading() as session:
            assert not await begins_once(session)
        # And the connection both had is as it was, back in the pool.
        async with database.session() as session:
            assert await begins_once(session)
