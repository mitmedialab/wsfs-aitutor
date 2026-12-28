"""Deleting people with their work (`scripts/delete_people.py`): whoever was
named and nobody whose email only looks like it, everything in their
workspaces, whatever table it is in, and nothing of what they wrote in
somebody else's."""

from collections.abc import Callable
from uuid import UUID

import pytest
from sqlalchemy import text

import main as app  # noqa: F401  (every table there is)
from conftest import TestActivity, TestClient, TestSession
from database.models.course_enrollment import CourseEnrollment
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from scripts.delete_people import delete_people, delete_with_what_it_holds, main
from wsfs import models as wsfs
from wsfs.__tests__.records import _Client, _student_in
from wsfs.__tests__.stand_in_host import put_together

@pytest.fixture
async def someone(test_session: TestSession, test_client: TestClient, test_activity: TestActivity):
    """Makes a student with a workspace, and one file in it of two versions."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    # Where a classmate may write in another's.
    test_activity.peer_to_peer = True
    test_session.add(test_activity)
    await test_session.commit()

    async def make(email: str) -> tuple[_Client, UUID, UUID, Callable]:
        user, header = await add_user_and_get_auth_header(test_session, email)
        [pair] = header.items()
        await CourseEnrollment(user_id=user.id, course_id=test_activity.course_id).create(test_session)
        workspace = await Workspace(name="Work", user_id=user.id, activity_id=test_activity.id).create(test_session)
        client = await _student_in(test_session, test_client, user, pair, workspace.id)
        entry, first = await client.create("main.py", f"{email}\n")
        second, answer = await client.write(entry, first, f"{email}\nmore\n")
        assert answer["rejected"] is False, answer

        async def joins(other: UUID) -> _Client:
            return await _student_in(test_session, test_client, user, pair, other)

        return client, entry, second, joins

    return make


async def _ask(question: str) -> list:
    async with db.engine.connect() as connection:
        return list((await connection.execute(text(question))).scalars())


def _yes(_: object) -> bool:
    return True


async def test_an_underscore_in_an_email_is_an_underscore(someone, capsys: pytest.CaptureFixture[str]):
    """To LIKE it is any one character: `a_b@` deleted `axb@` as well."""
    for email in ("a_b@example.edu", "axb@example.edu", "a\\b@example.edu"):
        await someone(email)
    shown: list[object] = []
    assert await delete_people(" A_b@Example.edu ", lambda found: shown.extend(found) or True) == 1
    assert shown == [("a_b@example.edu", 1)]
    assert await _ask("SELECT email FROM users ORDER BY email") == ["a\\b@example.edu", "axb@example.edu"]
    assert len(await _ask("SELECT id FROM workspaces")) == 2

    assert await main(["a_b@example.edu", "--yes"]) == 1
    assert "Nobody has the email" in capsys.readouterr().out
    assert await main(["a\\b@example.edu", "--yes"]) == 0
    assert await main(["%@example.edu", "--yes"]) == 0
    assert await _ask("SELECT email FROM users") == []


@pytest.mark.parametrize("who", ["%", " %% ", "", " "])
async def test_everybody_is_never_named(someone, who: str):
    await someone("ada@example.edu")
    assert await main([who, "--yes"]) == 1
    assert await _ask("SELECT email FROM users") == ["ada@example.edu"]


async def test_nobody_goes_until_somebody_said_yes_to_the_list(someone):
    _, entry, _, _ = await someone("ada@example.edu")
    assert await delete_people("ada@example.edu", lambda found: False) == 0
    assert await _ask("SELECT DISTINCT entry_id FROM wsfs_text_content") == [entry]


async def test_people_go_with_their_work_and_nobody_elses(someone, capsys: pytest.CaptureFixture[str]):
    me, entry, version, _ = await someone("me@example.edu")
    friend, their_entry, their_version, joins = await someone("friend@example.edu")

    # The friend helped in my file: refused, and all of theirs is still there.
    _, answer = await (await joins(UUID(me.at.rpartition("/")[2]))).write(entry, version, "me@example.edu\nhelped\n")
    assert answer["rejected"] is False, answer
    # And what the documents' host put together of it is nobody's: it holds nobody back.
    _ = await put_together(entry, "me@example.edu\nhelped\nand typed at once\n")
    _ = await put_together(their_entry, "friend@example.edu\nmore\nand typed at once\n")
    assert await main(["friend@example.edu", "--yes"]) == 1
    assert "wrote in somebody else's workspace" in capsys.readouterr().out
    assert await friend.text_of(their_entry, their_version) == "friend@example.edu\nmore\n"

    # I go with my workspace, the friend's part in it included.
    assert await delete_people("me@example.edu", _yes) == 1
    assert await _ask("SELECT email FROM users") == ["friend@example.edu"]
    assert await _ask("SELECT DISTINCT entry_id FROM wsfs_text_content") == [their_entry]
    assert await friend.text_of(their_entry, their_version) == "friend@example.edu\nmore\n"
    assert await _ask("SELECT count(*) FROM wsfs_text_content WHERE user_id IS NULL") == [1]

    # And now nothing of the friend's is in anybody else's.
    assert await delete_people("friend@example.edu", _yes) == 1
    for table in ("users", "workspaces", "wsfs_entries", "wsfs_text_content", "wsfs_heads"):
        assert await _ask(f"SELECT count(*) FROM {table}") == [0], table


async def test_every_table_there_is_can_be_gone_through(someone):
    """Also one that is made later, and one whose rows have no `id`."""
    client, *_ = await someone("ada@example.edu")
    async with db.engine.connect() as connection:
        tables = (await connection.execute(text("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"))).scalars().all()
        assert {"workspaces", "wsfs_text_content", "wsfs_chat_answers"} <= set(tables)
        for table in tables:
            await delete_with_what_it_holds(connection, table, "false")

        for made in (
            "CREATE TABLE wsfs_later (place uuid PRIMARY KEY REFERENCES workspaces (id) ON DELETE RESTRICT)",
            "CREATE TABLE wsfs_under_later (place uuid REFERENCES wsfs_later (place) ON DELETE RESTRICT)",
            "INSERT INTO wsfs_later SELECT id FROM workspaces",
            "INSERT INTO wsfs_under_later SELECT place FROM wsfs_later",
        ):
            await connection.execute(text(made))
        await delete_with_what_it_holds(connection, "workspaces", "id = :id", id=UUID(client.at.rpartition("/")[2]))
        for table in ("workspaces", "wsfs_later", "wsfs_under_later"):
            assert (await connection.execute(text(f"SELECT count(*) FROM {table}"))).scalar() == 0, table
        await connection.rollback()
