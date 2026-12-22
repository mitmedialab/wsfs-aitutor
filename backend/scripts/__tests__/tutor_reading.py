"""The tutor's reading report from the host's shell (`scripts/tutor_reading.py`):
its connection is read only before the report's own transaction begins, and
it prints the report of whatever the database holds."""

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from database.root import Database
from scripts.tutor_reading import main, read_only_engine


async def test_every_transaction_on_its_connection_is_read_only(test_db: Database):
    engine = read_only_engine()
    try:
        async with engine.connect() as connection:
            assert (await connection.execute(text("SHOW default_transaction_read_only"))).scalar() == "on"
            with pytest.raises(DBAPIError, match="read-only transaction"):
                await connection.execute(text("CREATE TABLE written_by_a_report (id int)"))
    finally:
        await engine.dispose()


async def test_it_prints_the_report_and_says_so_when_there_is_nothing_to_report(test_db: Database, capsys):
    assert await main(["--all"]) == 0
    printed = capsys.readouterr().out
    assert printed.startswith("# How the tutor reads") and "0 answers" in printed
    assert await main(["--days", "1", "--json"]) == 0
    assert capsys.readouterr().out.strip() == "[]"
