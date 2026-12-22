"""Storage-track micro-benchmark: what one save costs, at several history
lengths. Skipped unless STORAGE_BENCH=1 (it is a measurement, not a test).

Runs the real HTTP route in-process (httpx ASGITransport) against a POOLED
engine swapped in for the test's NullPool one, so connection set-up is not
counted. Per history length H it builds one file with H versions through the
real write path (`apply_within`, no HTTP), then times N saves through
`POST /transactions`, an Initialize, and a read of the file's first version.
Prints one JSON line per H prefixed `BENCH `.
"""

from __future__ import annotations

import json
import os
import statistics
import time
from uuid import uuid4

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel.ext.asyncio.session import AsyncSession

from conftest import TestClient, TestSession
from database.config import ConfigFromEnvironment, config_to_url
from database.root import db
from routes.__tests__.filesystems import a_course, created, someone, tables, work_of
from wsfs.backend import get_backend
from wsfs.contract import TextBody, Write
from wsfs.main import apply_within
from wsfs.minted import mint

pytestmark = pytest.mark.skipif(
    os.getenv("STORAGE_BENCH") != "1", reason="benchmark; set STORAGE_BENCH=1"
)

LINES = [f"    total = total + values[{i}]  # step {i}\n" for i in range(120)]


def text_at(i: int) -> str:
    """A 120-line program whose line i % 120 has been edited i times."""
    lines = list(LINES)
    lines[i % 120] = lines[i % 120].rstrip("\n") + f" ({i})\n"
    return "def main(values):\n    total = 0\n" + "".join(lines) + "    return total\n"


class Counter:
    def __init__(self) -> None:
        self.statements: list[str] = []
        self.server_s = 0.0
        self._t: float | None = None

    def before(self, conn, cursor, statement, *args):
        self.statements.append(statement)
        self._t = time.perf_counter()

    def after(self, conn, cursor, statement, *args):
        if self._t is not None:
            self.server_s += time.perf_counter() - self._t
            self._t = None


def pct(values: list[float], p: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(p * (len(ordered) - 1))))]


async def test_bench_save_cost(test_session: TestSession, test_client: TestClient):
    await tables(test_session)
    course, activity, _ = await a_course(test_session)
    histories = [int(h) for h in os.getenv("STORAGE_BENCH_HISTORIES", "1,200,2000").split(",")]
    saves = int(os.getenv("STORAGE_BENCH_SAVES", "60"))
    label = os.getenv("STORAGE_BENCH_LABEL", "unlabeled")

    # Pooled engine, as production runs.
    old = (db.engine, db.sessionmaker, db.sessionmaker_no_expire)
    engine = create_async_engine(
        config_to_url(ConfigFromEnvironment(), addon="asyncpg"), pool_size=10, max_overflow=40
    )
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False, close_resets_only=False)
    db.engine, db.sessionmaker, db.sessionmaker_no_expire = engine, maker, maker
    backend = get_backend()
    try:
        for history in histories:
            alice, alices = await someone(test_session, (course, "student"))
            ws = await work_of(test_session, alice, activity)
            at = f"/wsfs/workspaces/{ws.id}"
            # nine other files, so tree reads see a realistic workspace
            for k in range(9):
                r = await test_client.post(f"{at}/transactions", headers=alices, json=created(uuid4(), f"f{k}.py"))
                assert r.status_code == 200, r.text
            entry = uuid4()
            create = created(entry, "main.py")
            create["content"]["content"] = text_at(0)
            r = await test_client.post(f"{at}/transactions", headers=alices, json=create)
            assert r.status_code == 200, r.text
            first_version = version = create["transaction"]
            seed_t = time.perf_counter()
            for i in range(1, history):
                request = Write(
                    transaction=mint(), id=entry, content_version=version, content=TextBody(content=text_at(i))
                )
                async with backend.registry.visit(ws.id) as controller:
                    outcome = await controller.submit(
                        lambda: apply_within(backend, controller, alice.id, request)
                    )
                assert not outcome.response.rejected, outcome.response
                version = request.transaction
            seed_s = time.perf_counter() - seed_t

            walls: list[float] = []
            cpus: list[float] = []
            servers: list[float] = []
            counts: list[int] = []
            last_statements: list[str] = []
            for j in range(saves):
                body = {
                    "op": "write",
                    "transaction": str(mint()),
                    "id": str(entry),
                    "content_version": str(version),
                    "content": {"type": "text", "content": text_at(history + j)},
                }
                counter = Counter()
                event.listen(engine.sync_engine, "before_cursor_execute", counter.before)
                event.listen(engine.sync_engine, "after_cursor_execute", counter.after)
                t = time.perf_counter()
                c = time.process_time()
                r = await test_client.post(f"{at}/transactions", headers=alices, json=body)
                wall = time.perf_counter() - t
                cpu = time.process_time() - c
                event.remove(engine.sync_engine, "before_cursor_execute", counter.before)
                event.remove(engine.sync_engine, "after_cursor_execute", counter.after)
                assert r.status_code == 200, r.text
                version = body["transaction"]
                if j >= 5:  # warm-up
                    walls.append(wall * 1000)
                    cpus.append(cpu * 1000)
                    servers.append(counter.server_s * 1000)
                    counts.append(len(counter.statements))
                last_statements = counter.statements

            # Initialize (tree snapshot + token)
            inits = []
            for _ in range(10):
                t = time.perf_counter()
                r = await test_client.post(f"{at}/initialize", headers=alices, json={"outbox": []})
                inits.append((time.perf_counter() - t) * 1000)
                assert r.status_code == 200, r.text
            # Read the file's first version (a fold through the whole chain); fresh process cache each time
            olds = []
            for _ in range(5):
                backend.schema.text._reconstructions.__init__(budget=64 * 1024 * 1024)
                t = time.perf_counter()
                r = await test_client.get(
                    f"{at}/entries/{entry}/content", params={"content": first_version}, headers=alices
                )
                olds.append((time.perf_counter() - t) * 1000)
                assert r.status_code == 200, r.text
            result = {
                "label": label,
                "history": history,
                "seed_s": round(seed_s, 1),
                "statements_per_save": statistics.median(counts),
                "save_wall_ms_p50": round(statistics.median(walls), 2),
                "save_wall_ms_p95": round(pct(walls, 0.95), 2),
                "save_db_ms_p50": round(statistics.median(servers), 2),
                "save_python_cpu_ms_p50": round(statistics.median(cpus), 2),
                "initialize_ms_p50": round(statistics.median(inits), 2),
                "read_first_version_ms_p50": round(statistics.median(olds), 2),
            }
            print("\nBENCH " + json.dumps(result))
            if os.getenv("STORAGE_BENCH_SHOW_SQL") == "1":
                for s in last_statements:
                    print("   SQL", " ".join(s.split())[:160])
    finally:
        await engine.dispose()
        db.engine, db.sessionmaker, db.sessionmaker_no_expire = old
