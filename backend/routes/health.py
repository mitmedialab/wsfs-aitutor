"""Is this process up, and is it ready to serve?

`GET /healthz` -- LIVENESS. Answers 200 as long as the event loop runs, without
touching the database: Docker's healthcheck asks it, and a restart is the
answer only to a process that cannot answer this. A busy database must not make
a healthy process look dead (restarting it would drop every stream and every
tutor answer in flight).

`GET /readyz` -- READINESS. 200 when the database answers within two seconds and
its schema is at the migrations' head; 503 otherwise. A deploy waits for it
before it calls the new process up, and Caddy can ask it before sending traffic.
It also reports what an operator wants to see first when the app is slow: the
admission gate's counters, the connection pool, and how late the event loop is.

Both are outside the admission gate (`utils/admission.UNQUEUED_PATHS`). Neither
needs a sign-in, and neither says anything about anybody's data.
"""

from __future__ import annotations

import asyncio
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
        head = migrations_head()
        report["schema"] = {"applied": applied[0] if applied else None, "head": head}
        if applied is None or applied[0] != head:
            ready = False
    except Exception as error:  # the database is down, slow, or refusing us
        report["database"] = f"unreachable: {type(error).__name__}"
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
