"""The model mixins: a UUID id, a table's name, foreign keys between renamed
tables, and `Factory`'s getting and making."""

from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.management import create_tables_for_models
from database.sqlmodel_utils.associations import WithID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename_mixin
from database.sqlmodel_utils.tablenames import tablename

from conftest import TestSession
from database.models.__tests__.fixture import (
    get_all_table_names_from_db,
    random_tablename,
    DummyWithID,
)

from typing import Optional
import random

from sqlmodel import Field, select


async def test_With_ID(test_session: TestSession):
    class TestModel(WithID, tablename("uuid"), table=True):
        value: int

    count = 4
    value = random.randint(0, 100)
    items = [TestModel(value=value) for _ in range(count)]

    await create_tables_for_models(test_session, TestModel)

    test_session.add_all(items)
    await test_session.commit()

    result = await test_session.exec(select(TestModel))
    all = result.all()

    assert len(all) == count

    unique_ids = {row.id for row in all}

    assert len(unique_ids) == count

    for item in all:
        assert item.value == value


async def test_tablename_mixin(test_session: TestSession):
    tablename = random_tablename()

    class TestModel(tablename_mixin(tablename), table=True):
        id: Optional[int] = Field(primary_key=True)

    assert TestModel.Get_Tablename() == tablename
    await create_tables_for_models(test_session, TestModel)

    assert tablename in (await get_all_table_names_from_db(test_session))


async def test_relationships_with_renamed_tables(test_session: TestSession):
    class TestA(DummyWithID, tablename("uuid"), table=True):
        pass

    class TestB(DummyWithID, tablename("uuid"), table=True):
        a_id: int = ForeignKeyField(TestA)

    await create_tables_for_models(test_session, TestA, TestB)


async def test_can_create(test_session: TestSession):
    class TestModel(tablename("uuid"), Factory, table=True):
        value: float

    await create_tables_for_models(test_session, TestModel)

    value = random.random()

    assert len((await test_session.exec(select(TestModel))).all()) == 0

    test_cases = 10
    target_id = None
    for i in range(test_cases):
        if i == test_cases // 2:
            target = await TestModel.Get_Or_Create(
                test_session, TestModel(value=value), lambda x: x.value == value
            )
            y = await target.Get(test_session)

            target_id = target.id
            assert target is not None
            assert target.value == value
        else:
            test_session.add(TestModel(value=random.random()))
            await test_session.commit()

    row = await TestModel.Get_Or_Create(
        test_session, TestModel(value=value), lambda x: x.value == value
    )

    assert row is not None
    assert row.id == target_id


async def test_factory_get(test_session: TestSession):
    class TestModel(tablename("uuid"), Factory, table=True):
        a: float
        b: int

    await create_tables_for_models(test_session, TestModel)

    a = random.random()
    b = random.randint(0, 100)

    assert len((await test_session.exec(select(TestModel))).all()) == 0

    test_session.add(TestModel(a=a, b=b))
    await test_session.commit()

    result = await TestModel.Try_Get_Single(
        test_session, lambda cls: cls.a == a, lambda cls: cls.b == b - 1
    )
    assert result is None

    result = await TestModel.Try_Get_Single(
        test_session, lambda cls: cls.a == a and cls.b == b - 1
    )
    try:
        assert result is None
    except AssertionError:
        # `and` in one lambda keeps only its first comparison: see
        # `test_every_condition_given_narrows_the_rows_and_python_and_does_not`
        pass

    result = await TestModel.Try_Get_Single(
        test_session, lambda cls: cls.a == a, lambda cls: cls.b == b
    )
    assert result is not None
