"""The column helpers: what a JSON field stores for None, what an enum
field stores, and that either can be declared once on a shared base."""

from conftest import TestSession
from database.models.__tests__.fixture import DummyWithID
from database.sqlmodel_utils.columns import EnumField, PydanticJSONField
from database.sqlmodel_utils.management import create_tables_for_models
from database.sqlmodel_utils.tablenames import tablename

from pydantic import BaseModel
from sqlmodel import SQLModel, col, select, text

import enum


class Point(BaseModel):
    x: int
    y: int


class Color(enum.Enum):
    RED = "red-as-stored"


async def test_a_nullable_json_field_stores_none_as_sql_null(test_session: TestSession):
    """So `IS NULL` finds it. SQLAlchemy's own default stores a JSON `null`,
    which `IS NULL` never matches."""

    class Row(DummyWithID, tablename("uuid"), table=True):
        point: Point | None = PydanticJSONField(Point, nullable=True)

    await create_tables_for_models(test_session, Row)
    test_session.add_all([Row(point=None), Row(point=Point(x=1, y=2))])
    await test_session.commit()

    nulls = (await test_session.exec(select(Row).where(col(Row.point).is_(None)))).all()
    assert len(nulls) == 1
    assert nulls[0].point is None


async def test_an_enum_is_stored_by_value_not_by_name(test_session: TestSession):
    """So renaming a member is a change to code only."""

    class Row(DummyWithID, tablename("uuid"), table=True):
        color: Color = EnumField(Color, native_enum=False)

    await create_tables_for_models(test_session, Row)
    test_session.add(Row(color=Color.RED))
    await test_session.commit()

    raw_value = (await test_session.exec(text(f'SELECT color FROM "{Row.Get_Tablename()}"'))).one()  # type: ignore[call-overload]
    assert raw_value == ("red-as-stored",)


def test_a_field_declared_on_a_shared_base_serves_every_table():
    """Each table gets a column of its own: one `Column` can belong to one
    table only."""

    class Shared(SQLModel):
        color: Color = EnumField(Color, native_enum=False)
        point: Point | None = PydanticJSONField(Point, nullable=True)

    class First(Shared, DummyWithID, tablename("uuid"), table=True):
        pass

    class Second(Shared, DummyWithID, tablename("uuid"), table=True):
        pass

    for model in (First, Second):
        table = model.__table__  # pyright: ignore[reportAttributeAccessIssue]
        assert {"color", "point"} <= set(table.columns.keys())
    assert First.__table__.c.color is not Second.__table__.c.color  # pyright: ignore
