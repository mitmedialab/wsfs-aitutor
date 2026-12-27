"""What the warm server promises about the database and environment a run gets,
and which saved files make it re-import the app.
"""

from __future__ import annotations

import asyncio
import os
import pathlib
import uuid

import asyncpg
import dotenv
import pytest

from database.config import ConfigFromEnvironment
from quicktest.server import (
    LLM_KEYS,
    WrongDatabase,
    pin_environment,
    project_sources,
    reset_database,
)

THIS_CHECKOUT = {
    "DB_HOST": "127.0.0.1:5432",
    "QUICKTEST_DB_SYSTEM_ID": "a-system-identifier",
}
"""What `db-env.sh` hands a server for this checkout's database."""


# ── the environment ──────────────────────────────────────────────────────────


def test_a_run_never_sees_an_llm_key():
    environ = {**THIS_CHECKOUT, **{key: "a-key-that-costs-money" for key in LLM_KEYS}}
    pin_environment(environ)
    assert all(environ[key] == "" for key in LLM_KEYS)


def test_a_key_in_backend_env_cannot_come_back(
    monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path
):
    """The app calls `load_dotenv()`, which never overrides a variable already
    set: blanked first, a key in `.env` stays blank."""
    for name in (
        *LLM_KEYS,
        "DB_NAME",
        "ENVIRONMENT",
        "BLOB_S3_BUCKET",
        "HOCUSPOCUS_SECRET",
        *THIS_CHECKOUT,
    ):
        monkeypatch.setenv(name, "placeholder")
    for name, value in THIS_CHECKOUT.items():
        monkeypatch.setenv(name, value)
    pin_environment(os.environ)
    dotenv_file = tmp_path / ".env"
    dotenv_file.write_text(
        "OPENAI_API_KEY=a-key-from-dotenv\nCLAUDE_API_KEY=a-key-from-dotenv\n"
    )
    dotenv.load_dotenv(dotenv_file)
    assert os.environ["OPENAI_API_KEY"] == ""
    assert os.environ["CLAUDE_API_KEY"] == ""


def test_a_run_uses_the_quicktest_database_and_the_test_environment():
    environ = {**THIS_CHECKOUT, "DB_NAME": "postgres", "ENVIRONMENT": "development"}
    pin_environment(environ)
    assert environ["DB_NAME"] == "quicktest"
    assert environ["ENVIRONMENT"] == "test"


def test_blobs_stay_on_disk_and_the_secret_is_made_up_unless_the_shell_says_otherwise():
    defaults = dict(THIS_CHECKOUT)
    pin_environment(defaults)
    assert defaults["BLOB_S3_BUCKET"] == ""
    assert defaults["HOCUSPOCUS_SECRET"] == "only-for-tests"

    choices = {
        **THIS_CHECKOUT,
        "BLOB_S3_BUCKET": "a-test-bucket",
        "HOCUSPOCUS_SECRET": "another",
    }
    pin_environment(choices)
    assert choices["BLOB_S3_BUCKET"] == "a-test-bucket"
    assert choices["HOCUSPOCUS_SECRET"] == "another"


@pytest.mark.parametrize("missing", sorted(THIS_CHECKOUT))
def test_a_server_not_told_this_checkouts_database_does_not_start(missing: str):
    """Without `DB_HOST`, the app would take `.env`'s, which names another stack's."""
    environ = {k: v for k, v in THIS_CHECKOUT.items() if k != missing}
    with pytest.raises(WrongDatabase):
        pin_environment(environ)


# ── the database ─────────────────────────────────────────────────────────────


def _on(database: str, query: str, *args):
    """`query`'s value, on `database` of the Postgres the tests use."""
    config = ConfigFromEnvironment()
    host, _, port = config.DB_HOST.partition(":")

    async def ask():
        connection = await asyncpg.connect(
            host=host,
            port=int(port or 5432),
            user=config.DB_USER,
            password=config.DB_PASSWORD,
            database=database,
        )
        try:
            return await connection.fetchval(query, *args)
        finally:
            await connection.close()

    return asyncio.run(ask())


def _admin(query: str, *args):
    return _on("postgres", query, *args)


def _exists(name: str) -> bool:
    return bool(_admin("SELECT 1 FROM pg_database WHERE datname = $1", name))


@pytest.fixture
def throwaway():
    """A database name no one uses, dropped afterwards whatever happened."""
    name = f"quicktest_{uuid.uuid4().hex[:12]}"
    yield name
    _admin(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')


def test_a_postgres_that_is_not_this_checkouts_is_never_reset(throwaway: str):
    """Whatever the address says: the server's system identifier must be the
    one read off this checkout's container."""
    _admin(f'CREATE DATABASE "{throwaway}"')
    with pytest.raises(WrongDatabase):
        reset_database(throwaway, system_id="1")
    assert _exists(throwaway)
    with pytest.raises(WrongDatabase):
        reset_database(throwaway, system_id="")
    assert _exists(throwaway)


def test_this_checkouts_database_is_reset_empty(throwaway: str):
    ours = str(_admin("SELECT system_identifier FROM pg_control_system()"))
    reset_database(throwaway, system_id=ours)
    _on(throwaway, "CREATE TABLE left_behind (x int)")
    reset_database(throwaway, system_id=ours)
    assert _on(throwaway, "SELECT to_regclass('left_behind')") is None


# ── what makes it re-import the app ──────────────────────────────────────────


def test_only_the_apps_own_modules_are_watched(tmp_path: pathlib.Path):
    """A test is imported fresh by every run, so editing one needs no new
    import of the app; the venv, the blob store and quicktest itself are not
    the app."""
    for path in (
        "main.py",
        "routes/auth.py",
        "routes/__tests__/auth.py",
        ".venv/lib/site.py",
        "blobs/ab/cd.py",
        "quicktest/server.py",
        "frontend/node_modules/x.py",
        "routes/__pycache__/auth.py",
        "notes.txt",
    ):
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text("")
    watched_paths = {os.path.relpath(p, tmp_path) for p in project_sources(str(tmp_path))}
    assert watched_paths == {"main.py", "routes/auth.py"}
