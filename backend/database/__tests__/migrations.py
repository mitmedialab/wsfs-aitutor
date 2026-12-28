"""The migrations build exactly the tables the models declare.

A fresh database is upgraded to head, and then `alembic check` asks autogenerate
whether the models hold anything that database lacks: it must find nothing. The
migration is then taken all the way down and up again, so that `downgrade` is
known to work too. A model changed without a migration fails here.

The history starts at `initial`, which builds every table at once: the
revisions written before the first release, and the tests of the rows they
rewrote, were squashed into it on 2026-12-23, before any deployment held a row. A
later migration that rewrites stored rows also gets a test of its own here,
on rows written as the revision before it would have left them.
"""

from database.config import ConfigFromEnvironment
import database.models.all  # noqa: F401  (every table, for `SQLModel.metadata`)

import asyncpg
from sqlmodel import SQLModel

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


async def test_going_back_makes_every_room_anew():
    """The revision before kept in a browser what it had of a room, for as long
    as the rooms are of one generation, and would find here a copy of another."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "head")
        _alembic(env, "downgrade", "initial")
        assert await db.fetchval("SELECT generation FROM wsfs_rooms_generation") != ""


async def test_what_alembic_does_not_compare_is_as_the_models_say():
    """`alembic check` compares an index by its name and columns, and a column
    by its type: a BRIN index made as a b-tree passes, and so does a column
    that lost its compression. A revision that makes either again, as
    autogenerate would write it, fails here."""
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "head")
        methods = await connection.fetch(
            """
            SELECT index.relname, method.amname, index.reloptions
            FROM pg_class index JOIN pg_am method ON method.oid = index.relam
            WHERE index.relkind = 'i' AND index.relnamespace = 'public'::regnamespace AND method.amname <> 'btree'
            """
        )
        assert {(name, method): set(options or ()) for name, method, options in methods} == {
            (index.name, index.dialect_kwargs["postgresql_using"]): {
                f"{option}={value}" for option, value in index.dialect_kwargs["postgresql_with"].items()
            }
            for table in SQLModel.metadata.tables.values()
            for index in table.indexes
            if index.dialect_kwargs.get("postgresql_using")
        }
        compressed = await connection.fetch(
            """
            SELECT attrelid::regclass::text AS table, attname, attcompression FROM pg_attribute
            WHERE attcompression <> '' AND attrelid::regclass::text !~ '^pg_|information_schema'
            """
        )
        assert [tuple(row) for row in compressed] == [("wsfs_text_cache", "content", b"l")], compressed


async def test_what_holds_work_can_not_be_deleted_and_a_sign_in_is_given_its_time():
    """What used to go with its course is what now keeps the course from going."""
    ids = {name: uuid.uuid4() for name in ("user", "course", "activity", "workspace", "entry", "text", "question")}
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "head")
        for table, row in {
            "users": {"id": ids["user"], "email": "student@example.edu"},
            "courses": {"id": ids["course"], "name": "Course"},
            "course_activities": {"id": ids["activity"], "course_id": ids["course"], "name": "Week 1"},
            "workspaces": {"id": ids["workspace"], "kind": "work", "activity_id": ids["activity"], "user_id": ids["user"]},
            "wsfs_entries": {"id": ids["entry"], "workspace_id": ids["workspace"], "type": "file"},
        }.items():
            await _insert(db, table, row)
        await _insert(
            db,
            "wsfs_text_content",
            {
                "id": ids["text"],
                "entry_id": ids["entry"],
                "user_id": ids["user"],
                "position": 1,
                "size": 2,
                "delta": "[]",
                "origin": "typing",
            },
        )
        await _insert(
            db, "wsfs_chat_questions", {"id": ids["question"], "workspace_id": ids["workspace"], "user_id": ids["user"]}
        )
        for holder in ("users", "courses", "course_activities", "workspaces", "wsfs_entries"):
            for one in await db.fetch(f"SELECT id FROM {holder}"):
                try:
                    await db.execute(f"DELETE FROM {holder} WHERE id = $1", one["id"])
                except asyncpg.IntegrityConstraintViolationError:
                    continue
                raise AssertionError(f"{holder}: a row that holds work was deleted")
        for table in ("wsfs_text_content", "wsfs_chat_questions"):
            assert await db.fetchval(f"SELECT count(*) FROM {table}") == 1, table

        await db.execute("INSERT INTO after_auth_redirects (id, state, route) VALUES (gen_random_uuid(), 'begun', '/app/')")
        assert await db.fetchval("SELECT now() - created_at < interval '1 minute' FROM after_auth_redirects")


async def test_a_version_from_before_says_nothing_of_where_it_came_from_and_every_one_after_must():
    """And only what the documents' host put together may be nobody's."""
    ids = {name: uuid.uuid4() for name in ("user", "course", "activity", "workspace", "entry")}
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "initial")
        for table, row in {
            "users": {"id": ids["user"], "email": "student@example.edu"},
            "courses": {"id": ids["course"], "name": "Course"},
            "course_activities": {"id": ids["activity"], "course_id": ids["course"], "name": "Week 1"},
            "workspaces": {"id": ids["workspace"], "kind": "work", "activity_id": ids["activity"], "user_id": ids["user"]},
            "wsfs_entries": {"id": ids["entry"], "workspace_id": ids["workspace"], "type": "file"},
        }.items():
            await _insert(db, table, row)
        version = {"entry_id": ids["entry"], "user_id": ids["user"], "size": 2, "delta": "[]"}
        await _insert(db, "wsfs_text_content", version | {"id": uuid.uuid4(), "position": 1})
        _alembic(env, "upgrade", "head")
        assert [tuple(row) for row in await db.fetch("SELECT origin, user_id FROM wsfs_text_content")] == [(None, ids["user"])]

        for position, more, kept in (
            (2, {}, False),
            (3, {"origin": "run"}, True),
            (4, {"origin": "run", "user_id": None}, False),
            (5, {"origin": "merge", "user_id": None}, True),
        ):
            try:
                await _insert(db, "wsfs_text_content", version | {"id": uuid.uuid4(), "position": position} | more)
            except asyncpg.CheckViolationError:
                assert not kept, more
            else:
                assert kept, more

        # Going back, what was nobody's is by whoever wrote the version before it.
        _alembic(env, "downgrade", "initial")
        assert [tuple(row) for row in await db.fetch("SELECT DISTINCT user_id FROM wsfs_text_content")] == [(ids["user"],)]


async def _insert(db: asyncpg.Connection, table: str, row: dict[str, object]) -> None:
    """One row, with something plain in every column that must have a value and
    was not given one."""
    needed = await db.fetch(
        "SELECT column_name AS name, udt_name AS type FROM information_schema.columns "
        "WHERE table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL",
        table,
    )
    plain = {"timestamptz": "now()", "bool": "false", "int4": "0", "int8": "0", "jsonb": "'{}'", "json": "'{}'", "uuid": "gen_random_uuid()"}
    defaults = {one["name"]: plain.get(one["type"], "''") for one in needed if one["name"] not in row}
    columns = ", ".join([*row, *defaults])
    values = ", ".join([*(f"${n}" for n in range(1, len(row) + 1)), *defaults.values()])
    await db.execute(f"INSERT INTO {table} ({columns}) VALUES ({values})", *row.values())
