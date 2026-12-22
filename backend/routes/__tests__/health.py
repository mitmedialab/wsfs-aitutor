"""`/healthz` answers without the database; `/readyz` answers 200 only for a
database migrated to the head revision (`routes/health.py`)."""

from fastapi import status
from sqlalchemy import text

from conftest import TestClient, TestSession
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
