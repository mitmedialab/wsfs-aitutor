"""What `cli/health.sh` counts of people's work: the SQL it holds, run as it is
on tables that the models made. psql's own words are put in by hand."""

import re
from pathlib import Path

import pytest
from sqlalchemy import text as sql

from conftest import TestSession
from wsfs.contract import Refusal
from wsfs.__tests__.damaged import _write_a_history, me  # noqa: F401  (a fixture)
from wsfs.__tests__.records import _Client

HEALTH = Path(__file__).parents[2] / "cli" / "health.sh"


def _read_queries(hours: int) -> list[str]:
    script = re.search(r"<<'SQL'\n(.*)\nSQL\n", HEALTH.read_text(), re.S)
    assert script is not None
    statements = "\n".join(line for line in script[1].splitlines() if not line.startswith("\\"))
    return [one for one in statements.replace(":'tz'", "'UTC'").replace(":h", str(hours)).split(";") if "select" in one]


@pytest.fixture
async def answers(me: _Client, test_session: TestSession):  # noqa: F811
    """What the script's queries answer for a file with twelve saves, a merge,
    a version of the tutor's, one refused write, two saves kept beside it and a
    draft."""
    entry, (first, *_) = await _write_a_history(me)
    _, answer = await me.write(entry, first, "typed against a version long gone\n")
    assert answer["rejected"] is True, answer
    of_file = {"entry": entry}
    for origin, author in (("tutor", "user_id"), ("merge", "NULL")):
        _ = await test_session.execute(
            sql(f"""
                INSERT INTO wsfs_text_content (id, entry_id, user_id, origin, size, mime, delta, position, timestamp)
                SELECT gen_random_uuid(), entry_id, {author}, '{origin}', size, mime, '[]', position + 1, now()
                FROM wsfs_text_content WHERE entry_id = :entry
                ORDER BY position DESC LIMIT 1
            """),
            of_file,
        )
    refused = (
        await test_session.execute(sql("SELECT * FROM wsfs_refused_text_content WHERE entry_id = :entry"), of_file)
    ).mappings().one()
    columns = ", ".join(name for name in refused if name not in ("transaction", "id", "reason"))
    ids = ", ".join(name for name in ("transaction", "id") if name in refused)
    for reason in (Refusal.NOT_SEEN, Refusal.NOT_SEEN, Refusal.NOT_SHARED):
        _ = await test_session.execute(
            sql(f"""
                INSERT INTO wsfs_refused_text_content ({ids}, reason, {columns})
                SELECT {", ".join("gen_random_uuid()" for _ in ids.split(", "))}, :reason, {columns}
                FROM wsfs_refused_text_content WHERE entry_id = :entry AND reason = :was
            """),
            of_file | {"reason": reason, "was": refused["reason"]},
        )
    await test_session.commit()
    said = [await test_session.execute(sql(one)) for one in _read_queries(24)]
    return [[dict(row) for row in one.mappings()] for one in said]


async def test_what_people_saved_is_counted_apart_from_what_nobody_did(answers: list[list[dict[str, object]]]):
    """A merge is nobody's save, and the tutor's version no person's."""
    now, before = answers[0]
    assert (now["window"], now["saves"], now["merges"], now["students"]) == ("last 24h", 12, 1, 1)
    assert (before["saves"], before["merges"], before["refused"], before["kept beside"]) == (0, 0, 0, 0)


async def test_a_save_kept_beside_the_file_is_no_refusal(answers: list[list[dict[str, object]]]):
    """Two people typing at once keep saves beside the file all day, and so
    would hide what is worth a look."""
    now, *_ = answers[0]
    assert (now["refused"], now["kept beside"]) == (1, 3)
    assert answers[-1] == [{"reason": Refusal.ALREADY_WRITTEN, "n": 1}]
