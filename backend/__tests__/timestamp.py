import asyncio
from datetime import datetime

from requests import session
from sqlalchemy import TIMESTAMP
from sqlmodel import Field, asc, col, delete, desc, select
from conftest import TestSession
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.management import create_tables_for_models
from database.sqlmodel_utils.tablenames import tablename
from utils.time import now


class Dummy(Factory, tablename("uuid"), table=True):
    timestamp: datetime | None = Field(
        sa_type=TIMESTAMP(timezone=True),  # type: ignore
        nullable=True,
        index=True,
        default_factory=now,
        description="The time the model was created.",
    )


async def test_nullable_timestamp(test_session: TestSession):
    async def get_latest():
        return (
            await test_session.exec(
                select(Dummy)
                .where(col(Dummy.timestamp).is_not(None))
                .order_by(desc(Dummy.timestamp))
                .limit(1)
            )
        ).one_or_none()

    await create_tables_for_models(test_session, Dummy)

    oldest = await Dummy().create(test_session)
    assert (await get_latest()) == oldest

    with_none = await Dummy(timestamp=None).create(test_session)
    with_none.timestamp = None
    await test_session.commit()

    # check with_none has been insert
    assert (
        await test_session.exec(select(Dummy).where(Dummy.id == with_none.id))
    ).one() is not None

    assert (await get_latest()) == oldest

    youngest = await Dummy().create(test_session)
    assert (await get_latest()) == youngest


async def test_timestamp_sorting_with_None(test_session: TestSession):
    async def get_latest_including_none():
        return (
            await test_session.exec(
                select(Dummy).order_by(desc(Dummy.timestamp).nulls_last())
            )
        ).all()

    await create_tables_for_models(test_session, Dummy)
    await test_session.execute(delete(Dummy))

    count = 10
    expected_order: list[Dummy] = []
    for i in range(count):
        row = await Dummy().create(test_session)
        if i % 2 == 1:
            row.timestamp = None
            await test_session.commit()
            await test_session.refresh(row)
        else:
            expected_order.insert(0, row)

    assert len((await test_session.exec(select(Dummy))).all()) == count

    sorted_rows = await get_latest_including_none()
    for i, row in enumerate(expected_order):
        assert sorted_rows[i].id == row.id
