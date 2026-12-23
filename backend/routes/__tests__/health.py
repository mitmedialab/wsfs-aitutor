"""`/healthz` answers without the database; `/readyz` answers 200 only for a
database migrated to the head revision (`routes/health.py`)."""

import pytest
from fastapi import status
from sqlalchemy import Connection, event, text

from conftest import TestClient, TestSession
from database.root import db
from routes import health
from routes.health import migrations_head


async def test_liveness_needs_nothing(test_client: TestClient):
    answer = await test_client.get("/healthz")
    assert answer.status_code == status.HTTP_200_OK and answer.json()["status"] == "ok"


async def test_ready_only_at_the_head_revision(test_client: TestClient, test_session: TestSession):
    await test_session.exec(text("CREATE TABLE IF NOT EXISTS alembic_version (version_num varchar(32) PRIMARY KEY)"))  # type: ignore[call-overload]
    await test_session.exec(text("DELETE FROM alembic_version"))  # type: ignore[call-overload]
    await test_session.commit()

    unmigrated = await test_client.get("/readyz")
    assert unmigrated.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert unmigrated.json()["schema"] == {"applied": None, "head": migrations_head()}

    # A revision that is not the head: the one a database a release behind would name.
    await test_session.exec(text("INSERT INTO alembic_version VALUES ('a_release_behind')"))  # type: ignore[call-overload]
    await test_session.commit()
    behind = await test_client.get("/readyz")
    assert behind.status_code == status.HTTP_503_SERVICE_UNAVAILABLE

    await test_session.exec(text("UPDATE alembic_version SET version_num = :head").bindparams(head=migrations_head()))  # type: ignore[call-overload]
    await test_session.commit()
    ready = await test_client.get("/readyz")
    assert ready.status_code == status.HTTP_200_OK, ready.text
    assert ready.json()["status"] == "ready" and "loop_lag_ms" in ready.json()


async def _at_the_head(test_session: TestSession) -> None:
    await test_session.exec(text("CREATE TABLE IF NOT EXISTS alembic_version (version_num varchar(32) PRIMARY KEY)"))  # type: ignore[call-overload]
    await test_session.exec(text("DELETE FROM alembic_version"))  # type: ignore[call-overload]
    await test_session.exec(text("INSERT INTO alembic_version VALUES (:head)").bindparams(head=migrations_head()))  # type: ignore[call-overload]
    await test_session.commit()


async def test_not_ready_when_a_disk_is_nearly_full(
    test_client: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    await _at_the_head(test_session)
    well = await test_client.get("/readyz")
    assert well.status_code == status.HTTP_200_OK and well.json()["free_mb"]["disk"] > 0

    monkeypatch.setenv("READY_MIN_FREE_DISK_MB", str(10**9))
    low = await test_client.get("/readyz")
    assert low.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert "disk" in low.json()["low"]


async def test_not_ready_when_nothing_can_be_written(
    test_client: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    """Reads go on working on a database that takes no writes, as on a full
    disk; `default_transaction_read_only` stands in for one."""
    await _at_the_head(test_session)
    monkeypatch.setattr(health, "_written", (float("-inf"), None))
    @event.listens_for(db.sync_engine, "begin")
    def no_writes(connection: Connection) -> None:
        _ = connection.exec_driver_sql("SET TRANSACTION READ ONLY")

    try:
        refused = await test_client.get("/readyz")
    finally:
        event.remove(db.sync_engine, "begin", no_writes)
        health._written = (float("-inf"), None)
    assert refused.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert refused.json()["database"].startswith("a small write failed")
    assert refused.json()["schema"]["applied"] == migrations_head()
