"""The one migration builds exactly the tables the models declare.

A fresh database is upgraded to head, and then `alembic check` asks autogenerate
whether the models hold anything that database lacks: it must find nothing. The
migration is then taken all the way down and up again, so that `downgrade` is
known to work too. A model changed without a migration fails here.
"""

from database.config import ConfigFromEnvironment

import asyncpg

import os
import pathlib
import subprocess
import sys
import uuid

BACKEND = pathlib.Path(__file__).resolve().parents[2]


async def test_the_migrations_build_what_the_models_declare():
    config = ConfigFromEnvironment()
    host, _, port = config.DB_HOST.partition(":")
    name = f"migrations_{uuid.uuid4().hex[:12]}"
    admin = await asyncpg.connect(
        user=config.DB_USER,
        password=config.DB_PASSWORD,
        host=host,
        port=int(port or 5432),
        database=config.DB_NAME,
    )
    await admin.execute(f'CREATE DATABASE "{name}"')
    try:
        env = {**os.environ, "DB_NAME": name}
        for step in (
            ["upgrade", "head"],
            ["check"],
            ["downgrade", "base"],
            ["upgrade", "head"],
            ["check"],
        ):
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
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()
