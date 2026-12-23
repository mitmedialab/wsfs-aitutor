"""The migrations build exactly the tables the models declare.

A fresh database is upgraded to head, and then `alembic check` asks autogenerate
whether the models hold anything that database lacks: it must find nothing. The
migration is then taken all the way down and up again, so that `downgrade` is
known to work too. A model changed without a migration fails here.

The history starts at `initial`, which builds every table at once: the
revisions after the first squash, and the tests of the rows they rewrote,
were squashed into it on 2026-12-22, before any deployment held a row. A
later migration that rewrites stored rows also gets a test of its own here,
on rows written as the revision before it would have left them.
"""

from database.config import ConfigFromEnvironment
import database.models.all  # noqa: F401  (every table, for `SQLModel.metadata`)

import asyncpg
from sqlmodel import SQLModel

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hashlib
import json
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


async def test_0002_copied_pictures_shown_makes_the_pictures_of_earlier_copies_readable():
    """Copies made while the server copied a file and not the rows its
    pictures are read by: an activity, a copy of it and a copy of that, each
    with a student given its board. `other` is a picture in the first
    activity that no starter file names; the student writes its digest, and
    that of somebody else's picture, into a file of their own."""
    drawn, later, other, theirs = (hashlib.sha256(name).hexdigest() for name in (b"drawn", b"later", b"other", b"theirs"))
    at = datetime.now(timezone.utc)
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "0001_indexes_that_are_asked")

        async def insert(table: str, **row: object) -> uuid.UUID:
            row = {"id": uuid.uuid4(), **row}
            places = ", ".join(f"${n}" for n in range(1, len(row) + 1))
            await connection.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({places})", *row.values())
            return row["id"]  # type: ignore[return-value]

        user = await insert("users", email="student@example.edu", refresh_token_version=0)
        course = await insert("courses", name="Loops")

        async def activity(name: str) -> uuid.UUID:
            return await insert(
                "course_activities", course_id=course, name=name, peer_to_peer=False, timestamp=at, released_at=at
            )

        async def workspace(kind: str, activity: uuid.UUID) -> uuid.UUID:
            whose = {"user_id": user} if kind == "work" else {}
            return await insert("workspaces", kind=kind, activity_id=activity, name=kind, shared=False, **whose)

        async def file(workspace_id: uuid.UUID, text: str) -> uuid.UUID:
            digest = hashlib.sha256(text.encode()).hexdigest()
            await connection.execute(
                "INSERT INTO wsfs_texts (digest, content, size) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
                digest, text, len(text),
            )
            entry = await insert("wsfs_entries", workspace_id=workspace_id, type="file")
            await write(entry, position=1, seed=digest, delta="[]")
            return entry

        async def write(entry: uuid.UUID, **row: object) -> None:
            await insert(
                "wsfs_text_content",
                entry_id=entry, user_id=user, size=1, mime="text/plain", timestamp=at, **row,
            )

        async def keep(workspace_id: uuid.UUID, *digests: str) -> None:
            for digest in digests:
                await insert(
                    "wsfs_loose_blobs",
                    workspace_id=workspace_id, user_id=user, timestamp=at,
                    hash=digest, purpose="board", size=7, mime="image/png",
                )

        works: list[uuid.UUID] = []
        activities: list[uuid.UUID] = []
        board: uuid.UUID | None = None
        for number in range(3):
            week = await activity(f"week {number}")
            activities.append(await workspace("activity", week))
            entry = await file(activities[-1], f'{{"src": "asset:wsfs-{drawn}"}}')
            if board is not None:
                await insert(
                    "wsfs_cloned_entries",
                    source_workspace_id=activities[-2], target_workspace_id=activities[-1],
                    source_entry_id=board, target_entry_id=entry, user_id=user, timestamp=at,
                )
            board = entry
            works.append(await workspace("work", week))
            await file(works[-1], f'{{"src": "asset:wsfs-{drawn}"}}')
            await insert("given_starter_files", workspace_id=works[-1], source_entry_id=board)
        await keep(activities[0], drawn, drawn, later, other)
        await file(works[0], f"asset:wsfs-{other} asset:wsfs-{theirs}")
        await keep(await workspace("work", await activity("another")), theirs)
        # Staff put a second picture on the last copy's board since: nobody has been given it.
        await keep(activities[2], later)
        await write(board, position=2, delta=json.dumps([{"insert": later}]))  # type: ignore[arg-type]

        before = await connection.fetch("SELECT * FROM wsfs_loose_blobs")
        _alembic(env, "upgrade", "0002_copied_pictures_shown")

        readable: dict[uuid.UUID, list[str]] = {}
        for row in await connection.fetch("SELECT workspace_id, hash FROM wsfs_loose_blobs"):
            readable.setdefault(row["workspace_id"], []).append(row["hash"])
        assert sorted(readable[activities[0]]) == sorted([drawn, drawn, later, other]), "as it was"
        assert readable[activities[1]] == [drawn]
        assert sorted(readable[activities[2]]) == sorted([drawn, later])
        assert [readable.get(work) for work in works] == [[drawn], [drawn], [drawn]]

        # Going back keeps them, and coming again adds none.
        after = await connection.fetch("SELECT * FROM wsfs_loose_blobs ORDER BY id")
        assert len(after) == len(before) + 5
        _alembic(env, "downgrade", "0001_indexes_that_are_asked")
        _alembic(env, "upgrade", "0002_copied_pictures_shown")
        assert await connection.fetch("SELECT * FROM wsfs_loose_blobs ORDER BY id") == after


async def test_a_sign_in_in_progress_outlives_the_deploy_that_gives_it_a_time():
    """`0006_sign_ins_are_forgotten`: a row from before is there after, made now, and the
    version before can still add one, which it does without a time."""
    old = "INSERT INTO after_auth_redirects (id, state, route) VALUES ($1, $2, '/app/')"
    async with _fresh_database() as (env, connection):
        _alembic(env, "upgrade", "0005_answers_kept_as_given")
        await connection.execute(old, uuid.uuid4(), "begun-before")

        _alembic(env, "upgrade", "0006_sign_ins_are_forgotten")

        await connection.execute(old, uuid.uuid4(), "begun-by-the-version-before")
        rows = await connection.fetch(
            "SELECT state, now() - created_at < interval '1 minute' AS recent FROM after_auth_redirects ORDER BY state"
        )
        assert [tuple(row) for row in rows] == [("begun-before", True), ("begun-by-the-version-before", True)]


async def test_0008_work_is_not_deleted_keeps_the_rows_and_refuses_to_delete_what_holds_work():
    """Rows written before it are all there after, and what used to go with
    their course is what now keeps the course from going."""
    ids = {name: uuid.uuid4() for name in ("user", "course", "activity", "workspace", "entry", "text", "question")}
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "0007_rooms_have_copies")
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
            {"id": ids["text"], "entry_id": ids["entry"], "user_id": ids["user"], "position": 1, "size": 2, "delta": "[]"},
        )
        await _insert(
            db, "wsfs_chat_questions", {"id": ids["question"], "workspace_id": ids["workspace"], "user_id": ids["user"]}
        )
        _alembic(env, "upgrade", "0008_work_is_not_deleted")
        for holder in ("users", "courses", "course_activities", "workspaces", "wsfs_entries"):
            for one in await db.fetch(f"SELECT id FROM {holder}"):
                try:
                    await db.execute(f"DELETE FROM {holder} WHERE id = $1", one["id"])
                except asyncpg.IntegrityConstraintViolationError:
                    continue
                raise AssertionError(f"{holder}: a row that holds work was deleted")
        for table in ("wsfs_text_content", "wsfs_chat_questions"):
            assert await db.fetchval(f"SELECT count(*) FROM {table}") == 1, table

        # Run again after it was cut short half way: it finishes.
        await db.execute(
            "ALTER TABLE wsfs_names DROP CONSTRAINT wsfs_names_entry_id_fkey, "
            "ADD CONSTRAINT wsfs_names_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES wsfs_entries (id) ON DELETE CASCADE, "
            "ADD CONSTRAINT wsfs_names_entry_id_fkey_new FOREIGN KEY (entry_id) REFERENCES wsfs_entries (id) ON DELETE RESTRICT NOT VALID"
        )
        await db.execute("UPDATE alembic_version SET version_num = '0007_rooms_have_copies'")
        _alembic(env, "upgrade", "0008_work_is_not_deleted")
        rules = await db.fetch(
            "SELECT conname, confdeltype::text AS rule, convalidated FROM pg_constraint "
            "WHERE contype = 'f' AND conrelid = 'wsfs_names'::regclass ORDER BY conname"
        )
        assert [tuple(rule) for rule in rules] == [
            ("wsfs_names_entry_id_fkey", "r", True),
            ("wsfs_names_user_id_fkey", "r", True),
        ]


async def test_an_upgrade_that_a_lock_stopped_part_way_can_be_run_again():
    """A backup is reading a table that one of several revisions changes, so
    that one gives up after five seconds. What the revisions before it did
    stays done, and is written down as done: the next start goes on from there."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "0003_usage_counts_thinking")
        async with db.transaction():
            await db.fetch("SELECT * FROM after_auth_redirects")
            try:
                _alembic(env, "upgrade", "head")
            except AssertionError as stopped:
                assert "lock timeout" in str(stopped)
            else:
                raise AssertionError("0006 changed a table that was being read")
        assert await db.fetchval("SELECT version_num FROM alembic_version") == "0005_answers_kept_as_given"
        _alembic(env, "upgrade", "head")
        _alembic(env, "check")


async def test_0004_answers_say_if_cut_short_can_itself_be_cut_short():
    """Stopped before its check was validated, it finishes when run again."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "0003_usage_counts_thinking")
        await db.execute(
            "ALTER TABLE wsfs_chat_answers ADD COLUMN cut_short varchar, "
            "ADD CONSTRAINT wsfs_chat_answers_stopped_or_interrupted_check "
            "CHECK (cut_short IN ('stopped', 'interrupted')) NOT VALID"
        )
        _alembic(env, "upgrade", "head")
        _alembic(env, "check")
        assert await db.fetchval(
            "SELECT convalidated FROM pg_constraint WHERE conname = 'wsfs_chat_answers_stopped_or_interrupted_check'"
        )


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
