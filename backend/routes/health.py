"""Is this process up, and is it ready to serve?

`GET /healthz` -- LIVENESS. Answers 200 as long as the event loop runs, without
touching the database: Docker's healthcheck asks it, and a restart is the
answer only to a process that cannot answer this. A busy database must not make
a healthy process look dead (restarting it would drop every stream and every
tutor answer in flight).

`GET /readyz` -- READINESS. 200 when the database answers within two seconds,
its schema is at the migrations' head, a small write goes through, and the disks
have room; 503 otherwise, saying which failed. A deploy waits for it before it
calls the new process up, and Caddy can ask it before sending traffic. It is
also what a monitor outside this host should ask (DEPLOY.md, "Being told"): on
a full disk every read still works and every save fails. It also reports what
an operator wants to see first when the app is slow: the admission gate's
counters, the connection pool, and how late the event loop is.

Both are outside the admission gate (`utils/admission.UNQUEUED_PATHS`). Neither
needs a sign-in, and neither says anything about anybody's data.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import time
from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy import text

from database.root import db
from utils.admission import Admission

router = APIRouter(tags=["health"])

STARTED_AT = time.time()

WRITE_CHECKED_FOR_SECONDS = 10.0
"""How long one try at writing stands for: anybody may ask `/readyz`, as often
as they like."""

DISKS = {"disk": "/", "blobs": "./blobs"}
"""What is measured, by the name it is reported under. In production `/` is
Docker's own disk, where Postgres's volume is as well, and `./blobs` the folder
mounted from the host, which holds the uploaded files when there is no bucket."""


def min_free_mb() -> int:
    """`READY_MIN_FREE_DISK_MB`: free space under this is not ready."""
    return int(os.getenv("READY_MIN_FREE_DISK_MB") or 1024)


@lru_cache(maxsize=1)
def migrations_head() -> str | None:
    """The newest revision in `alembic/versions`, read once."""
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    ini = Path(__file__).resolve().parents[1] / "alembic.ini"
    config = Config(str(ini))
    config.set_main_option("script_location", str(ini.parent / "alembic"))
    return ScriptDirectory.from_config(config).get_current_head()


async def _loop_lag_ms() -> float:
    """How late a zero-second sleep wakes: a direct reading of how busy the loop is."""
    asked = time.perf_counter()
    await asyncio.sleep(0)
    return round((time.perf_counter() - asked) * 1000, 2)


_written: tuple[float, str | None] = (float("-inf"), None)


async def _write_failure() -> str | None:
    """Why a small write to the database fails, or nothing if it works.

    A TEMPORARY TABLE, because it has to be given disk space there and then: on
    a full disk, a small update of a row that is already there still succeeds,
    and so does a line in the write-ahead log.
    """
    global _written
    checked_at, failure = _written
    if time.monotonic() - checked_at >= WRITE_CHECKED_FOR_SECONDS:
        try:
            async with db.session() as session:
                _ = await session.exec(text("CREATE TEMPORARY TABLE readyz ON COMMIT DROP AS SELECT 1"))  # type: ignore[call-overload]
                await session.commit()
            failure = None
        except Exception as error:  # full, read-only, or out of something else
            cause = getattr(error, "orig", None)
            failure = type(getattr(cause, "__cause__", None) or cause or error).__name__
        _written = (time.monotonic(), failure)
    return failure


def _free_mb() -> dict[str, int]:
    return {
        name: shutil.disk_usage(path).free // 2**20
        for name, path in DISKS.items()
        if os.path.exists(path)
    }


@router.get("/healthz", include_in_schema=False)
async def healthz() -> dict[str, object]:
    return {"status": "ok", "uptime_s": round(time.time() - STARTED_AT)}


@router.get("/readyz", include_in_schema=False)
async def readyz() -> JSONResponse:
    report: dict[str, object] = {"loop_lag_ms": await _loop_lag_ms()}
    ready = True
    try:
        async with asyncio.timeout(2):
            async with db.session() as session:
                migrated = (await session.exec(text("SELECT to_regclass('alembic_version')"))).one()[0]  # type: ignore[call-overload]
                applied = (
                    None
                    if migrated is None
                    else (await session.exec(text("SELECT version_num FROM alembic_version"))).first()  # type: ignore[call-overload]
                )
            failure = await _write_failure()
        head = migrations_head()
        report["schema"] = {"applied": applied[0] if applied else None, "head": head}
        if applied is None or applied[0] != head:
            ready = False
        if failure is not None:
            report["database"] = f"a small write failed: {failure}"
            ready = False
    except Exception as error:  # the database is down, slow, or refusing us
        report["database"] = f"unreachable: {type(error).__name__}"
        ready = False
    free = _free_mb()
    report["free_mb"] = free
    if low := [name for name, mb in free.items() if mb < min_free_mb()]:
        report["low"] = low
        ready = False
    gate = Admission.latest
    if gate is not None:
        report["admission"] = {
            "limit": gate.limit,
            "admitted": gate.admitted_count,
            "waited": gate.wait_count,
            "shed": gate.shed_count,
        }
    report["pool"] = db.pool_status()
    report["status"] = "ready" if ready else "not ready"
    return JSONResponse(report, status_code=200 if ready else 503)
