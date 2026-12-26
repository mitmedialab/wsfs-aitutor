"""A damaged history says so and never answers with a wrong text: every version
that can still be reached from either end of the chain reads as it was written,
and one damaged file keeps nothing else from being stored."""

from base64 import b64encode
from uuid import UUID

import pytest
from sqlalchemy import text as sql
from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs.contract import Refusal
from wsfs.documents import CONTENT, open_document
from wsfs.models import TextContent
from wsfs.text import DamagedText, Text

from .records import _Client, _student_in

VERSIONS = 12


@pytest.fixture
async def me(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
) -> _Client:
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    return await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)


async def _write_a_history(me: _Client) -> tuple[UUID, dict[UUID, str]]:
    """A file and what each of its versions said: lines added, one taken out,
    and characters that aren't one byte or one unit each."""
    said = "from random import choice\n"
    entry, version = await me.create("main.py", said)
    texts = {version: said}
    for n in range(1, VERSIONS):
        said = said.replace(f"line {n - 2} é🙂\n", "") if n % 4 == 0 else f"{said}line {n} é🙂\n"
        version, answer = await me.write(entry, version, said)
        assert answer["rejected"] is False, answer
        texts[version] = said
    return entry, texts


async def _run(statement: str, **values: object) -> None:
    async with db.engine.begin() as connection:
        assert (await connection.execute(sql(statement), values)).rowcount == 1


async def _read_all(entry: UUID, texts: dict[UUID, str], *, committed: bool = False) -> list[str]:
    """How each version reads in a process that remembers nothing."""
    text, answers = Text(), list[str]()
    async with db.session() as session:
        positions = {
            id: position
            for id, position in await session.exec(
                select(col(TextContent.id), col(TextContent.position)).where(col(TextContent.entry_id) == entry)
            )
        }
        for version, said in texts.items():
            read = text.read_committed if committed else text.at
            try:
                answers.append("right" if await read(session, entry, positions[version]) == said else "WRONG")
            except DamagedText:
                answers.append("damaged")
    return answers


DOES_NOT_FIT = """'[{"retain": 3}, {"delete": "nothing of the sort"}]'::jsonb"""
TOO_LONG = "delta || '[{\"insert\": \"x\"}]'::jsonb"
NOT_A_DELTA = """'{"what": 1}'::jsonb"""


@pytest.mark.parametrize("committed", [False, True], ids=["at", "read_committed"])
@pytest.mark.parametrize("damage", [DOES_NOT_FIT, TOO_LONG, NOT_A_DELTA], ids=["does not fit", "too long", "no delta"])
async def test_every_version_still_reads_when_one_delta_is_damaged(me: _Client, damage: str, committed: bool):
    entry, texts = await _write_a_history(me)
    await _run(f"UPDATE wsfs_text_content SET delta = {damage} WHERE id = :id", id=list(texts)[6])
    assert await _read_all(entry, texts, committed=committed) == ["right"] * VERSIONS


MOVED = (
    "UPDATE wsfs_text_content SET delta = jsonb_set(delta, '{0,retain}', to_jsonb((delta->0->>'retain')::int - 1)) "
    "WHERE id = :id"
)
"""Every length stays as it was."""


@pytest.mark.parametrize("committed", [False, True], ids=["at", "read_committed"])
@pytest.mark.parametrize("damaged", [1, 5, 6, 7, 10])
async def test_an_insertion_put_elsewhere_is_never_built_on(me: _Client, damaged: int, committed: bool):
    """The versions before it read from the beginning. Walked on from there,
    each one after it was as long as it should be, and wrong."""
    entry, texts = await _write_a_history(me)
    await _run(MOVED, id=list(texts)[damaged])
    answers = await _read_all(entry, texts, committed=committed)
    assert "WRONG" not in answers
    assert answers[:damaged] == ["right"] * damaged
    assert answers[-1] == "right"


async def test_what_neither_end_reaches_is_said_to_be_damaged(me: _Client):
    entry, texts = await _write_a_history(me)
    for damaged in (4, 8):
        await _run(f"UPDATE wsfs_text_content SET delta = {TOO_LONG} WHERE id = :id", id=list(texts)[damaged])
    assert await _read_all(entry, texts) == ["right"] * 4 + ["damaged"] * 4 + ["right"] * 4


async def test_a_wrong_cached_text_is_not_served_and_the_next_write_replaces_it(me: _Client):
    entry, texts = await _write_a_history(me)
    await _run("UPDATE wsfs_text_cache SET content = 'garbage' WHERE entry_id = :entry", entry=entry)
    assert await _read_all(entry, texts) == ["right"] * VERSIONS
    [*_, newest] = texts
    after = texts[newest] + "after\n"
    version, answer = await me.write(entry, newest, after)
    assert answer["rejected"] is False, answer
    assert await _read_all(entry, {**texts, version: after}) == ["right"] * (VERSIONS + 1)
    async with db.session() as session:
        [cached] = await session.exec(sql("SELECT content FROM wsfs_text_cache"))  # type: ignore[call-overload]
    assert cached[0] == after


async def test_a_write_to_a_file_nobody_can_read_is_kept_and_refused_by_itself(me: _Client):
    entry, texts = await _write_a_history(me)
    await _run("UPDATE wsfs_text_cache SET content = 'garbage' WHERE entry_id = :entry", entry=entry)
    await _run(f"UPDATE wsfs_text_content SET delta = {DOES_NOT_FIT} WHERE id = :id", id=list(texts)[6])
    [*_, newest] = texts
    typed = "all of it, typed again\n"
    kept, answer = await me.write(entry, newest, typed)
    assert (answer["rejected"], answer["reason"]) == (True, Refusal.UNREADABLE)
    assert await me.text_of(entry, kept) == typed
    # Nor can it have a document, so what somebody typed has nothing to go into.
    doc = open_document()
    doc[CONTENT] += "typed\n"
    _, answer = await me.submit(op="save", id=str(entry), document=str(entry), update=b64encode(doc.get_update()).decode())
    assert (answer["rejected"], answer["reason"]) == (True, Refusal.UNREADABLE)
    # The rest of the workspace goes on.
    other, first = await me.create("other.py", "one\n")
    second, answer = await me.write(other, first, "two\n")
    assert answer["rejected"] is False, answer
    assert await me.text_of(other, second) == "two\n"
