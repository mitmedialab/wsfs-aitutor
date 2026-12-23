"""`Factory`: how its conditions combine, and what making a row that can't
be made gives back. Each test makes a table of its own."""

from conftest import TestSession
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.management import create_tables_for_models
from database.sqlmodel_utils.tablenames import tablename

from pytest import CaptureFixture, LogCaptureFixture, raises
from sqlmodel import Field

from uuid import uuid4


async def test_every_condition_given_narrows_the_rows_and_python_and_does_not(
    test_session: TestSession,
):
    class Row(tablename("uuid"), Factory, table=True):
        a: int
        b: int

    await create_tables_for_models(test_session, Row)
    await Row(a=1, b=2).create(test_session)

    # two conditions, two lambdas: both must hold, and b doesn't
    assert (
        await Row.Try_Get_Single(
            test_session, lambda cls: cls.a == 1, lambda cls: cls.b == 3
        )
        is None
    )

    # one lambda joined with `and`: only `a == 1` reaches the query
    assert (
        await Row.Try_Get_Single(test_session, lambda cls: cls.a == 1 and cls.b == 3)
        is not None
    )


async def test_a_clash_on_another_unique_column_gives_none(test_session: TestSession):
    """Retried with fresh ids, as if the id had collided, and then given up."""

    class Row(tablename("uuid"), Factory, table=True):
        code: str = Field(unique=True)

    await create_tables_for_models(test_session, Row)
    code = uuid4().hex
    await Row(code=code).create(test_session)

    assert await Row.Try_Create(test_session, Row(code=code)) is None

    # what `get_or_create` does when its conditions miss the row that clashes
    with raises(ValueError, match="Failed to create"):
        await Row(code=code).get_or_create(test_session, lambda cls: cls.code == "other")


async def test_what_is_logged_of_a_row_that_was_not_made_is_not_what_it_held(
    test_session: TestSession, caplog: LogCaptureFixture, capsys: CaptureFixture[str]
):
    class Person(tablename("uuid"), Factory, table=True):
        email: str = Field(unique=True)

    await create_tables_for_models(test_session, Person)
    await Person(email="somebody@example.edu").create(test_session)
    assert await Person.Try_Create(test_session, Person(email="somebody@example.edu")) is None

    said = caplog.text + capsys.readouterr().out
    assert "A Person was not added: IntegrityError (" in said and "email_key" in said
    assert "somebody" not in said
