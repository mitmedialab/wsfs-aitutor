"""`create_tables_for_models`: what it makes, and what it does when it cannot.

The tests' database has no migrations run on it: each test makes the tables
it uses with this, so a table's parents must be made first or named in the
same call. Every table here has a name of its own, so nothing another test
made is touched.
"""

from conftest import TestSession
from database.models.__tests__.fixture import DummyWithID, get_all_table_names_from_db
from database.sqlmodel_utils.associations import ForeignKeyField
from database.sqlmodel_utils.management import create_tables_for_models
from database.sqlmodel_utils.tablenames import tablename

from pytest import CaptureFixture, raises
from sqlalchemy.exc import ProgrammingError
from sqlmodel import select


async def tables_in(session: TestSession) -> set[str]:
    return set(await get_all_table_names_from_db(session))


def a_parent_child_and_bystander():
    """Three tables nobody has made: a child whose key points at a parent,
    and a bystander that points at nothing."""

    class Parent(DummyWithID, tablename("uuid"), table=True):
        pass

    class Child(DummyWithID, tablename("uuid"), table=True):
        parent_id: int = ForeignKeyField(Parent)

    class Bystander(DummyWithID, tablename("uuid"), table=True):
        pass

    return Parent, Child, Bystander


async def test_a_parent_named_before_its_child_makes_both(test_session: TestSession):
    Parent, Child, _ = a_parent_child_and_bystander()

    await create_tables_for_models(test_session, Parent, Child)

    tables = await tables_in(test_session)
    assert Parent.Get_Tablename() in tables
    assert Child.Get_Tablename() in tables


async def test_a_missing_parent_table_fails_the_whole_batch_silently(
    test_session: TestSession, capsys: CaptureFixture[str]
):
    """Nothing is raised, and nothing in the call is made.

    The child's `CREATE TABLE` names a table that isn't there, Postgres
    refuses it, and every table in the call goes with it, since they are
    made in one transaction. The error is printed and swallowed, so the
    first sign of it is a later query: `relation ... does not exist`.
    """
    _, Child, Bystander = a_parent_child_and_bystander()

    await create_tables_for_models(test_session, Bystander, Child)

    assert "Exception trying to create tables" in capsys.readouterr().out
    tables = await tables_in(test_session)
    assert Child.Get_Tablename() not in tables
    assert Bystander.Get_Tablename() not in tables

    with raises(ProgrammingError, match="does not exist"):
        await test_session.exec(select(Bystander))
    await test_session.rollback()
