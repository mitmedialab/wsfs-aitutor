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

