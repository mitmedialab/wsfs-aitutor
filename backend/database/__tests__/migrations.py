"""The migrations build exactly the tables the models declare.

A fresh database is upgraded to head, and then `alembic check` asks autogenerate
whether the models hold anything that database lacks: it must find nothing. The
migration is then taken all the way down and up again, so that `downgrade` is
known to work too. A model changed without a migration fails here.

The history starts at `initial`, which builds every table at once. A later
migration that rewrites stored rows also gets a test of its own here, on rows
written as the revision before it would have left them.
"""

from database.config import ConfigFromEnvironment

import asyncpg

from contextlib import asynccontextmanager
import os
import pathlib
import subprocess
import sys
import uuid
from typing import AsyncIterator

BACKEND = pathlib.Path(__file__).resolve().parents[2]


@asynccontextmanager
async def _fresh_database() -> AsyncIterator[tuple[dict[str, str], asyncpg.Connection]]:
    """An empty database of its own: the environment alembic reaches it with,
    and a connection to it. Dropped afterwards."""
    config = ConfigFromEnvironment()
    host, _, port = config.DB_HOST.partition(":")
    # Named after the run's own database, so parallel runs (one database per
    # worker) and other people's databases on the same server never collide.
    name = f"{config.DB_NAME}_mig_{uuid.uuid4().hex[:12]}"

    async def reach(database: str) -> asyncpg.Connection:
        return await asyncpg.connect(
            user=config.DB_USER, password=config.DB_PASSWORD, host=host, port=int(port or 5432), database=database
        )

    admin = await reach(config.DB_NAME)
    await admin.execute(f'CREATE DATABASE "{name}"')
    connection = None
    try:
        connection = await reach(name)
        yield {**os.environ, "DB_NAME": name}, connection
    finally:
        if connection is not None:
            await connection.close()
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


def _alembic(env: dict[str, str], *step: str) -> str:
    result = subprocess.run(
        [sys.executable, "-m", "alembic", "--config", "alembic.ini", *step],
        cwd=BACKEND,
        env=env,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, (
        f"alembic {' '.join(step)}:\n{result.stdout}\n{result.stderr}"
    )
    return result.stdout + result.stderr


async def test_the_migrations_build_what_the_models_declare():
    async with _fresh_database() as (env, _):
        for step in (
            ["upgrade", "head"],
            ["check"],
            ["downgrade", "base"],
            ["upgrade", "head"],
            ["check"],
        ):
            _alembic(env, *step)



# -- heads ---------------------------------------------------------------------


async def _rows_as_initial_left_them(connection: asyncpg.Connection) -> dict[str, uuid.UUID]:
    """A workspace written the way the `initial` revision's code wrote it: an
    entry created, renamed, moved and written twice; a folder; an entry made
    and deleted; a file whose newest content is bytes. Returns the ids."""
    ids = {name: uuid.uuid4() for name in (
        "user", "course", "activity", "workspace", "folder", "file", "gone", "picture",
    )}
    tx = lambda: uuid.uuid4()  # noqa: E731
    await connection.execute("INSERT INTO users (id, email, refresh_token_version, platform_admin, guest) VALUES ($1, $2, 0, false, false)", ids["user"], f"{ids['user']}@x")
    await connection.execute("INSERT INTO courses (id, name, description) VALUES ($1, $2, '')", ids["course"], f"c{ids['course']}")
    await connection.execute(
        "INSERT INTO course_activities (id, timestamp, course_id, name, released_at, time_zone, peer_to_peer)"
        " VALUES ($1, now(), $2, 'a', now(), 'UTC', false)", ids["activity"], ids["course"])
    await connection.execute(
        "INSERT INTO workspaces (id, kind, activity_id, user_id, name, shared) VALUES ($1, 'work', $2, $3, 'w', false)",
        ids["workspace"], ids["activity"], ids["user"])
    position = 0

    async def log(table: str, entry: str, columns: dict, at: int, transaction: uuid.UUID) -> None:
        names = ", ".join(["id", "entry_id", "user_id", "position", "timestamp", "utc_offset", *columns])
        marks = ", ".join(f"${i}" for i in range(1, 7 + len(columns)))
        await connection.execute(
            f"INSERT INTO {table} ({names}) VALUES ({marks})",
            transaction, ids[entry], ids["user"], at, _at(at), at, *columns.values(),
        )

    async def create(entry: str, kind: str, name: str, parent: str | None, text: str | None):
        nonlocal position
        position += 1
        await connection.execute("INSERT INTO wsfs_entries (id, workspace_id, type) VALUES ($1, $2, $3)", ids[entry], ids["workspace"], kind)
        t = tx()
        await log("wsfs_names", entry, {"name": name}, position, t)
        await log("wsfs_parentage", entry, {"parent_entry_id": None if parent is None else ids[parent]}, position, t)
        await log("wsfs_deletions", entry, {"deleted": False}, position, t)
        if text is not None:
            await log("wsfs_text_content", entry, {"size": len(text), "mime": "text/plain", "delta": f'[{{"insert": "{text}"}}]'}, position, t)

    async def change(table: str, entry: str, columns: dict) -> uuid.UUID:
        nonlocal position
        position += 1
        t = tx()
        await log(table, entry, columns, position, t)
        return t

    await create("folder", "folder", "src", None, None)
    await create("file", "file", "main.py", None, "a")
    await create("gone", "file", "old.py", None, "x")
    await create("picture", "file", "pic.png", None, "p")
    ids["renamed"] = await change("wsfs_names", "file", {"name": "app.py"})
    ids["moved"] = await change("wsfs_parentage", "file", {"parent_entry_id": ids["folder"]})
    await change("wsfs_text_content", "file", {"size": 2, "mime": "text/plain", "delta": '[{"retain": 1}, {"insert": "b"}]'})
    ids["written"] = await change("wsfs_text_content", "file", {"size": 3, "mime": "text/plain", "delta": '[{"retain": 2}, {"insert": "c"}]'})
    ids["deleted"] = await change("wsfs_deletions", "gone", {"deleted": True})
    ids["bytes"] = await change("wsfs_blob_content", "picture", {"size": 9, "mime": "image/png", "hash": "f" * 64})
    ids["last"] = await change("wsfs_names", "folder", {"name": "lib"})
    ids["position"] = position  # type: ignore[assignment]
    return ids


def _at(position: int):
    from datetime import datetime, timedelta, timezone

    return datetime(2026, 9, 1, tzinfo=timezone.utc) + timedelta(seconds=position)


async def test_heads_are_built_from_the_logs_they_summarize():
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "initial")
        ids = await _rows_as_initial_left_them(connection)
        _alembic(env, "upgrade", "0001_heads")
        heads = {
            row["entry_id"]: row
            for row in await connection.fetch("SELECT * FROM wsfs_heads WHERE workspace_id = $1", ids["workspace"])
        }
        assert len(heads) == 4
        file = heads[ids["file"]]
        assert (file["name"], file["name_version"], file["parent_entry_id"], file["parent_version"]) == (
            "app.py", ids["renamed"], ids["folder"], ids["moved"])
        assert (file["content_version"], file["content_kind"], file["content_position"]) == (ids["written"], "text", 8)
        assert (file["modified_version"], file["modified_accepted_at"], file["modified_offset"]) == (ids["written"], _at(8), 8)
        assert heads[ids["gone"]]["deleted"] and heads[ids["gone"]]["deleted_version"] == ids["deleted"]
        assert (heads[ids["picture"]]["content_version"], heads[ids["picture"]]["content_kind"]) == (ids["bytes"], "binary")
        folder = heads[ids["folder"]]
        assert (folder["name"], folder["content_version"], folder["modified_version"]) == ("lib", None, ids["last"])
        assert await connection.fetchval(
            "SELECT position FROM wsfs_workspace_heads WHERE workspace_id = $1", ids["workspace"]
        ) == ids["position"]
        _alembic(env, "downgrade", "initial")
        _alembic(env, "upgrade", "0001_heads")


async def test_heads_refuse_a_history_two_writers_broke():
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "initial")
        ids = await _rows_as_initial_left_them(connection)
        # what F1's second writer leaves: two writes at one position
        await connection.execute(
            "INSERT INTO wsfs_text_content (id, entry_id, user_id, position, timestamp, size, mime, delta)"
            " SELECT $1, entry_id, user_id, position, timestamp, size, mime, delta FROM wsfs_text_content WHERE id = $2",
            uuid.uuid4(), ids["written"],
        )
        result = subprocess.run(
            [sys.executable, "-m", "alembic", "--config", "alembic.ini", "upgrade", "0001_heads"],
            cwd=BACKEND, env=env, capture_output=True, text=True,
        )
        assert result.returncode != 0
        assert "two rows of one property at one position" in result.stderr


async def test_one_membership_each_keeps_the_least_privileged_duplicate_and_archives_the_rest():
    """Revision 0002, on rows as `initial` let them be: duplicate enrollments,
    subscriptions and blocks, as double submits made them. The survivor is
    the least privileged row (an enrollment's lowest role, the guest-link
    subscription), ties to the smallest id."""
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "initial")
        user, other, course, activity, workspace = (uuid.uuid4() for _ in range(5))
        await connection.execute(
            "INSERT INTO users (id, email, refresh_token_version)"
            " VALUES ($1, 'a@x', 0), ($2, 'b@x', 0)",
            user, other,
        )
        await connection.execute(
            "INSERT INTO courses (id, name, description) VALUES ($1, 'c', '')", course
        )
        await connection.execute(
            "INSERT INTO course_activities (id, course_id, name, peer_to_peer, released_at, timestamp)"
            " VALUES ($1, $2, 'a', false, now(), now())",
            activity, course,
        )
        await connection.execute(
            "INSERT INTO workspaces (id, kind, name, shared, user_id, activity_id)"
            " VALUES ($1, 'work', 'w', false, $2, $3)",
            workspace, user, activity,
        )
        # Enrolled three times: as a student by a launch, as an instructor by an admin, again as a student.
        for role in ("student", "instructor", "student"):
            await connection.execute(
                "INSERT INTO course_enrollments (id, user_id, course_id, role) VALUES ($1, $2, $3, $4)",
                uuid.uuid4(), user, course, role,
            )
        await connection.execute(
            "INSERT INTO course_enrollments (id, user_id, course_id, role) VALUES ($1, $2, $3, 'student')",
            uuid.uuid4(), other, course,
        )
        # Joined twice, once by a guest link.
        for by_guest_link in (True, False):
            await connection.execute(
                "INSERT INTO workspace_subscriptions (id, workspace_id, user_id, by_guest_link) VALUES ($1, $2, $3, $4)",
                uuid.uuid4(), workspace, other, by_guest_link,
            )
        for _ in range(2):
            await connection.execute(
                "INSERT INTO activity_user_access_blocks (id, activity_id, user_id) VALUES ($1, $2, $3)",
                uuid.uuid4(), activity, other,
            )
            await connection.execute(
                "INSERT INTO activity_role_access_blocks (id, activity_id, role) VALUES ($1, $2, 'assistant')",
                uuid.uuid4(), activity,
            )

        upgraded = _alembic(env, "upgrade", "head")
        _alembic(env, "check")

        assert "course_enrollments: 2 duplicate row(s)" in upgraded, upgraded

        enrollments = await connection.fetch(
            "SELECT user_id, role FROM course_enrollments WHERE course_id = $1 ORDER BY role", course
        )
        assert sorted((row["user_id"], row["role"]) for row in enrollments) == sorted(
            [(user, "student"), (other, "student")]
        )
        subscriptions = await connection.fetch(
            "SELECT by_guest_link FROM workspace_subscriptions WHERE workspace_id = $1", workspace
        )
        assert [row["by_guest_link"] for row in subscriptions] == [True]
        assert await connection.fetchval("SELECT count(*) FROM activity_user_access_blocks") == 1
        assert await connection.fetchval("SELECT count(*) FROM activity_role_access_blocks") == 1

        archived = await connection.fetch(
            "SELECT table_name, row FROM migration_archive WHERE revision = '0002_one_membership_each' ORDER BY table_name"
        )
        assert [row["table_name"] for row in archived] == [
            "activity_role_access_blocks",
            "activity_user_access_blocks",
            "course_enrollments",
            "course_enrollments",
            "workspace_subscriptions",
        ]

        # The constraint now holds: a second enrollment is refused by the database.
        try:
            await connection.execute(
                "INSERT INTO course_enrollments (id, user_id, course_id, role) VALUES ($1, $2, $3, 'student')",
                uuid.uuid4(), other, course,
            )
        except asyncpg.UniqueViolationError:
            pass
        else:
            raise AssertionError("a second enrollment was stored")

        # Down and up again: the indexes go and come back; the archive stays.
        _alembic(env, "downgrade", "initial")
        assert await connection.fetchval("SELECT count(*) FROM migration_archive") == 5
        _alembic(env, "upgrade", "head")
        assert await connection.fetchval("SELECT count(*) FROM migration_archive") == 5
