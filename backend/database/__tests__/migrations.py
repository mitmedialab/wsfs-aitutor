"""The migrations build exactly the tables the models declare.

A fresh database is upgraded to head, and then `alembic check` asks autogenerate
whether the models hold anything that database lacks: it must find nothing. The
migration is then taken all the way down and up again, so that `downgrade` is
known to work too. A model changed without a migration fails here.

A migration that rewrites stored rows also gets a test of its own, on rows
written as the revision before it would have left them.
"""

from database.config import ConfigFromEnvironment

import asyncpg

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
    name = f"migrations_{uuid.uuid4().hex[:12]}"
    reach = dict(
        user=config.DB_USER,
        password=config.DB_PASSWORD,
        host=host,
        port=int(port or 5432),
    )
    admin = await asyncpg.connect(**reach, database=config.DB_NAME)
    await admin.execute(f'CREATE DATABASE "{name}"')
    connection = None
    try:
        connection = await asyncpg.connect(**reach, database=name)
        yield {**os.environ, "DB_NAME": name}, connection
    finally:
        if connection is not None:
            await connection.close()
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


def _alembic(env: dict[str, str], *step: str) -> None:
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


async def test_the_shared_texts_upgrade_and_its_downgrade_preserve_every_text():
    """`wsfs_texts` converts the creates already stored, and its downgrade
    turns them back: every version row reads the same text before, between
    and after, and only the create rows change on the way."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "lti")

        starter = 'print("hello")\n' * 40
        user, course, event, workspace = (uuid.uuid4() for _ in range(4))
        await db.execute(
            "INSERT INTO users (id, email, refresh_token_version) VALUES ($1, 'migrating@example.edu', 0)",
            user,
        )
        await db.execute("INSERT INTO courses (id, name) VALUES ($1, 'Migrating')", course)
        await db.execute(
            "INSERT INTO course_events (id, timestamp, course_id, name, description, chat_endpoint, peer_to_peer)"
            " VALUES ($1, now(), $2, 'Week 1', '', '', false)",
            event,
            course,
        )
        await db.execute(
            "INSERT INTO workspaces (id, user_id, course_event_id, shared, name) VALUES ($1, $2, $3, false, 'w')",
            workspace,
            user,
            event,
        )

        position = 0

        async def create(text: str, with_cache: bool) -> uuid.UUID:
            """A file created as the revision before stored one: its text in
            its delta, and (as it did then) a cache row at the create."""
            nonlocal position
            entry, deletion_id = uuid.uuid4(), uuid.uuid4()
            position += 1
            await db.execute("INSERT INTO wsfs_entries (id, workspace_id, type) VALUES ($1, $2, 'file')", entry, workspace)
            await db.execute(
                "INSERT INTO wsfs_deletions (id, entry_id, user_id, deleted, position, timestamp) VALUES ($1, $2, $3, false, $4, now())",
                deletion_id, entry, user, position,
            )
            await db.execute(
                "INSERT INTO wsfs_text_content (id, entry_id, user_id, size, mime, delta, position, timestamp)"
                " VALUES ($1, $2, $3, $4, 'text/plain', $5::jsonb, $6, now())",
                deletion_id, entry, user, len(text.encode()),
                json.dumps([{"insert": text}] if text else []), position,
            )
            if with_cache:
                await db.execute(
                    "INSERT INTO wsfs_text_cache (id, entry_id, content_id, content) VALUES ($1, $2, $3, $4)",
                    uuid.uuid4(), entry, deletion_id, text,
                )
            return deletion_id

        untouched = await create(starter, with_cache=True)
        edited = await create(starter, with_cache=False)
        empty = await create("", with_cache=True)
        position += 1
        await db.execute(
            "INSERT INTO wsfs_text_content (id, entry_id, user_id, size, mime, delta, position, timestamp)"
            " SELECT $1, entry_id, user_id, size + 2, mime, $2::jsonb, $3, now() FROM wsfs_text_content WHERE id = $4",
            uuid.uuid4(),
            json.dumps([{"insert": "# "}]),
            position,
            edited,
        )

        async def rows() -> dict[uuid.UUID, tuple[object, ...]]:
            return {
                row["id"]: (json.loads(row["delta"]), row["size"], row["position"])
                for row in await db.fetch("SELECT id, delta, size, position FROM wsfs_text_content")
            }

        before = await rows()

        _alembic(env, "upgrade", "head")
        digest = hashlib.sha256(starter.encode()).hexdigest()
        assert [tuple(row) for row in await db.fetch("SELECT digest, content, size FROM wsfs_texts")] == [
            (digest, starter, len(starter.encode()))
        ], "two creates of one text store it once"
        seeds = {row["id"]: (row["seed"], json.loads(row["delta"])) for row in await db.fetch("SELECT id, seed, delta FROM wsfs_text_content")}
        assert seeds[untouched] == seeds[edited] == (digest, [])
        assert seeds[empty] == (None, []), "an empty create has nothing to share"
        assert [s for i, s in seeds.items() if i not in (untouched, edited, empty)] == [(None, [{"insert": "# "}])]
        assert [row["content_id"] for row in await db.fetch("SELECT content_id FROM wsfs_text_cache")] == [empty], (
            "a cache row at a converted create stored its text a second time"
        )

        _alembic(env, "downgrade", "lti")
        assert await rows() == before


async def test_release_dates_open_each_activity_when_it_opened_before_and_its_downgrade_keeps_that():
    """`release_dates` copies each activity's `timestamp`, which was when it
    opened to students, into `released_at`, in UTC. Its downgrade copies
    `released_at` back, so the code before it still opens each activity
    when it was last set to open."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "workspace_kinds")

        course, event = uuid.uuid4(), uuid.uuid4()
        opens = datetime(2027, 1, 5, 14, tzinfo=timezone.utc)
        await db.execute("INSERT INTO courses (id, name) VALUES ($1, 'Releasing')", course)
        await db.execute(
            "INSERT INTO course_events (id, timestamp, course_id, name, description, chat_endpoint, peer_to_peer)"
            " VALUES ($1, $2, $3, 'Week 1', '', '', false)",
            event,
            opens,
            course,
        )

        _alembic(env, "upgrade", "release_dates")
        row = await db.fetchrow("SELECT timestamp, released_at, time_zone FROM course_events WHERE id = $1", event)
        assert tuple(row) == (opens, opens, "UTC")

        later = datetime(2027, 2, 1, 14, tzinfo=timezone.utc)
        await db.execute("UPDATE course_events SET released_at = $1 WHERE id = $2", later, event)
        _alembic(env, "downgrade", "workspace_kinds")
        assert await db.fetchval("SELECT timestamp FROM course_events WHERE id = $1", event) == later


async def test_course_activities_renames_in_place_and_its_downgrade_renames_back():
    """`course_activities` renames the course event tables and their
    `course_event_id` columns, and drops the description: every row is where
    it was, under its new name. Its downgrade puts the old names back, with
    an empty description."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "tutor_settings")

        user, course, event, other, association, slug, workspace = (uuid.uuid4() for _ in range(7))
        await db.execute(
            "INSERT INTO users (id, email, refresh_token_version) VALUES ($1, 'renaming@example.edu', 0)",
            user,
        )
        await db.execute("INSERT INTO courses (id, name) VALUES ($1, 'Renaming')", course)
        for activity, name in ((event, "Week 1"), (other, "Week 2")):
            await db.execute(
                "INSERT INTO course_events (id, timestamp, released_at, course_id, name, description, chat_endpoint, peer_to_peer)"
                " VALUES ($1, now(), now(), $2, $3, 'Made-up instructions.', '', false)",
                activity,
                course,
                name,
            )
        await db.execute(
            "INSERT INTO cours_event_associations (id, course_event_id, supporting_course_event_id) VALUES ($1, $2, $3)",
            association,
            event,
            other,
        )
        await db.execute(
            "INSERT INTO course_event_slugs (id, course_event_id, slug) VALUES ($1, $2, 'week-1')", slug, event
        )
        await db.execute(
            "INSERT INTO workspaces (id, user_id, course_event_id, shared, name) VALUES ($1, $2, $3, false, 'w')",
            workspace,
            user,
            event,
        )

        _alembic(env, "upgrade", "course_activities")
        assert await db.fetchval("SELECT name FROM course_activities WHERE id = $1", event) == "Week 1"
        assert tuple(
            await db.fetchrow(
                "SELECT activity_id, supporting_activity_id FROM activity_associations WHERE id = $1", association
            )
        ) == (event, other)
        assert await db.fetchval("SELECT activity_id FROM activity_slugs WHERE id = $1", slug) == event
        assert await db.fetchval("SELECT activity_id FROM workspaces WHERE id = $1", workspace) == event
        assert "description" not in {
            row["column_name"]
            for row in await db.fetch(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'course_activities'"
            )
        }

        _alembic(env, "downgrade", "tutor_settings")
        assert await db.fetchval("SELECT description FROM course_events WHERE id = $1", event) == ""
        assert await db.fetchval("SELECT course_event_id FROM course_event_slugs WHERE id = $1", slug) == event
        assert await db.fetchval("SELECT course_event_id FROM workspaces WHERE id = $1", workspace) == event


async def test_starter_file_metadata_makes_each_starter_file_an_object_and_drops_the_old_tables():
    """`starter_file_metadata` turns each path in an activity's
    `starter_files` into an object holding it, in order, and drops the old
    starter file tables with their rows. Its downgrade makes each a path
    again, and the tables again, empty."""
    async with _fresh_database() as (env, db):
        _alembic(env, "upgrade", "given_starter_files")

        user, course, event, bare, workspace, old = (uuid.uuid4() for _ in range(6))
        await db.execute(
            "INSERT INTO users (id, email, refresh_token_version) VALUES ($1, 'starting@example.edu', 0)",
            user,
        )
        await db.execute("INSERT INTO courses (id, name) VALUES ($1, 'Starting')", course)
        settings = {"tutor_enabled": True, "starter_files": ["/activity/main.py", "/activity/data/"], "layout": "full"}
        for activity, name, config in ((event, "Week 1", json.dumps(settings)), (bare, "Week 2", "null")):
            await db.execute(
                "INSERT INTO course_activities (id, timestamp, released_at, course_id, name, chat_endpoint, peer_to_peer, workspace_config)"
                " VALUES ($1, now(), now(), $2, $3, '', false, $4::json)",
                activity,
                course,
                name,
                config,
            )
        await db.execute(
            "INSERT INTO workspaces (id, kind, user_id, activity_id, shared, name) VALUES ($1, 'work', $2, $3, false, 'w')",
            workspace,
            user,
            event,
        )
        await db.execute(
            "INSERT INTO starter_files (id, activity_id, path, content) VALUES ($1, $2, 'main.py', 'print(1)')", old, event
        )
        await db.execute(
            "INSERT INTO starter_file_meta_data (id, starter_file_id, content) VALUES ($1, $2, '# Made up')", uuid.uuid4(), old
        )
        await db.execute(
            "INSERT INTO starter_file_placements (id, starter_file_id, workspace_id) VALUES ($1, $2, $3)",
            uuid.uuid4(),
            old,
            workspace,
        )

        async def config_of(activity: uuid.UUID):
            return json.loads(await db.fetchval("SELECT workspace_config::text FROM course_activities WHERE id = $1", activity))

        async def tables() -> set[str]:
            return {
                row["table_name"]
                for row in await db.fetch(
                    "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'starter_file%'"
                )
            }

        _alembic(env, "upgrade", "starter_file_metadata")
        assert await config_of(event) == {
            **settings,
            "starter_files": [{"path": "/activity/main.py"}, {"path": "/activity/data/"}],
        }
        assert await config_of(bare) is None
        assert await tables() == set()

        await db.execute(
            "UPDATE course_activities SET workspace_config = $1::json WHERE id = $2",
            json.dumps(
                {
                    **settings,
                    "starter_files": [
                        {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
                        {"path": "/activity/data/", "metadata": None},
                    ],
                }
            ),
            event,
        )
        _alembic(env, "downgrade", "given_starter_files")
        assert await config_of(event) == settings
        assert await tables() == {"starter_files", "starter_file_meta_data", "starter_file_placements"}
        assert await db.fetchval("SELECT count(*) FROM starter_files") == 0
