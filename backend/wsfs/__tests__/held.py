"""How long a workspace can be held: every wait and every hold is bounded.

A unit of work that runs into one of the limits in `wsfs/limits.py` is rolled
back and answered 503 with `Retry-After`, which the client retries. Each test
shrinks the limit it exercises, so a run takes well under a second.

Run them with:

    ./backend/cli/quicktest.sh backend/wsfs/__tests__/held.py
"""

import asyncio
import time
from typing import Any
from uuid import uuid4

from sqlalchemy import event, text

from conftest import TestClient, TestSession
from routes.__tests__.filesystems import a_course, created, someone, tables, work_of
from wsfs import controller as controller_module
from wsfs import limits, service
from wsfs import main as wsfs_main
from wsfs.backend import get_backend
from wsfs.blobs import digest_of
from wsfs.contract import BinaryBody, Create, TextBody, Type, Write
from wsfs.controller import ControllerRegistry
from wsfs.minted import mint


async def a_file(test_session: TestSession, test_client: TestClient):
    """A student's work holding `main.py`, and what writing it needs."""
    await tables(test_session)
    course, activity, _ = await a_course(test_session)
    alice, alices = await someone(test_session, (course, "student"))
    workspace = await work_of(test_session, alice, activity)
    entry = uuid4()
    create = created(entry, "main.py")
    at = f"/wsfs/workspaces/{workspace.id}"
    assert (await test_client.post(f"{at}/transactions", headers=alices, json=create)).status_code == 200
    return workspace, alice, alices, entry, create["transaction"], at


def a_write(entry, version, content: str) -> dict:
    return {
        "op": "write",
        "transaction": str(mint()),
        "id": str(entry),
        "content_version": str(version),
        "content": {"type": "text", "content": content},
    }


async def test_a_writer_behind_another_process_s_lock_is_told_to_come_back(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """Another process (here, a bare session) holds the workspace's row and
    does not let go. The app's writer waits `LOCK_TIMEOUT`, not for ever, and
    is answered 503 with `Retry-After`; once the row is free, the same write
    goes through."""
    monkeypatch.setattr(limits, "LOCK_TIMEOUT", "300ms")
    workspace, _, alices, entry, version, at = await a_file(test_session, test_client)
    backend = get_backend()

    async with backend.database.session() as holder:
        await holder.execute(
            text("SELECT position FROM wsfs_workspace_heads WHERE workspace_id = :w FOR UPDATE").bindparams(
                w=workspace.id
            )
        )
        write = a_write(entry, version, "while it was held\n")
        started = time.monotonic()
        answer = await test_client.post(f"{at}/transactions", headers=alices, json=write)
        waited = time.monotonic() - started
        assert answer.status_code == 503, answer.text
        assert answer.headers["retry-after"] == str(limits.RETRY_AFTER_SECONDS)
        assert waited < 3, waited
        await holder.rollback()

    again = await test_client.post(f"{at}/transactions", headers=alices, json=write)
    assert again.status_code == 200, again.text
    now = await test_client.get(f"{at}/entries/{entry}/content", headers=alices)
    assert now.json()["content"] == "while it was held\n"


async def test_a_writer_queued_behind_a_stuck_write_in_its_own_process_is_told_to_come_back(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """In one process the writes to a workspace queue in its controller,
    before the database is asked. A write stuck in front holds that queue; the
    next writer waits `QUEUE_WAIT_SECONDS` and is answered 503."""
    monkeypatch.setattr(controller_module, "QUEUE_WAIT_SECONDS", 0.3)
    workspace, alice, alices, entry, version, at = await a_file(test_session, test_client)
    backend = get_backend()
    let_go = asyncio.Event()

    real_cas = service._cas

    async def stuck_cas(*args, **kwargs):
        await let_go.wait()
        return await real_cas(*args, **kwargs)

    monkeypatch.setattr(service, "_cas", stuck_cas)

    async def the_stuck_write():
        request = Write(transaction=mint(), id=entry, content_version=version, content=TextBody(content="first\n"))
        async with backend.registry.visit(workspace.id) as controller:
            return await controller.submit(
                lambda: wsfs_main.apply_within(backend, controller, alice.id, request)
            )

    stuck = asyncio.create_task(the_stuck_write())
    await asyncio.sleep(0.05)  # it holds the queue now
    answer = await test_client.post(
        f"{at}/transactions", headers=alices, json=a_write(entry, version, "second\n")
    )
    assert answer.status_code == 503, answer.text
    assert "retry-after" in answer.headers

    let_go.set()
    outcome = await stuck
    assert not outcome.response.rejected


async def test_a_unit_of_work_stalled_between_statements_lets_go_of_the_workspace(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """A coroutine stalls with its transaction open (an outside call that
    hangs, say). Postgres ends the connection after `IDLE_TIMEOUT`, which
    frees the workspace for everybody else at once; the stalled unit of work
    fails with `WorkspaceBusy` when it wakes, and nothing it did is kept."""
    monkeypatch.setattr(limits, "IDLE_TIMEOUT", "300ms")
    workspace, alice, _, entry, version, _ = await a_file(test_session, test_client)
    backend = get_backend()

    real_cas = service._cas

    async def stalling_cas(*args, **kwargs):
        answer = await real_cas(*args, **kwargs)
        await asyncio.sleep(1.0)  # the transaction is open and idle
        return answer

    monkeypatch.setattr(service, "_cas", stalling_cas)

    async def stalled_write():
        request = Write(transaction=mint(), id=entry, content_version=version, content=TextBody(content="stalled\n"))
        # A registry of its own: another process's queue, so the check below
        # is not queued behind it in this one.
        registry = ControllerRegistry(backend.database, backend.schema.stream)
        async with registry.visit(workspace.id) as controller:
            return await controller.submit(
                lambda: wsfs_main.apply_within(backend, controller, alice.id, request)
            )

    stalled = asyncio.create_task(stalled_write())
    await asyncio.sleep(0.7)  # past the idle limit, still before the stall ends

    # The row is free: another session takes it without waiting.
    async with backend.database.session() as other:
        await other.execute(text("SET LOCAL lock_timeout = '100ms'"))
        await other.execute(
            text("SELECT position FROM wsfs_workspace_heads WHERE workspace_id = :w FOR UPDATE").bindparams(
                w=workspace.id
            )
        )
        await other.rollback()

    try:
        await stalled
        raise AssertionError("the stalled unit of work committed")
    except limits.WorkspaceBusy:
        pass


async def test_a_statement_that_runs_too_long_is_stopped(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """Any one statement inside a unit of work is stopped at
    `STATEMENT_TIMEOUT`, and the writer is answered 503."""
    monkeypatch.setattr(limits, "STATEMENT_TIMEOUT", "300ms")
    _, _, alices, entry, version, at = await a_file(test_session, test_client)

    real_cas = service._cas

    async def slow_statement_cas(submission, *args, **kwargs):
        await submission.session.execute(text("SELECT pg_sleep(2)"))
        return await real_cas(submission, *args, **kwargs)

    monkeypatch.setattr(service, "_cas", slow_statement_cas)
    started = time.monotonic()
    answer = await test_client.post(f"{at}/transactions", headers=alices, json=a_write(entry, version, "slow\n"))
    assert answer.status_code == 503, answer.text
    assert time.monotonic() - started < 1.5


async def test_the_limits_end_with_the_unit_of_work(test_session: TestSession, test_client: TestClient):
    """The limits are local to the write's transaction: a session that comes
    after it, on whatever connection, has the server's defaults."""
    _, _, alices, entry, version, at = await a_file(test_session, test_client)
    answer = await test_client.post(f"{at}/transactions", headers=alices, json=a_write(entry, version, "x\n"))
    assert answer.status_code == 200
    async with get_backend().database.session() as after:
        lock_timeout = (await after.execute(text("SHOW lock_timeout"))).scalar_one()
        idle = (await after.execute(text("SHOW idle_in_transaction_session_timeout"))).scalar_one()
    assert (lock_timeout, idle) == ("0", "0")


async def test_the_blob_store_is_asked_before_the_workspace_is_locked(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """Asking the blob store is a network call in production (S3). It is made
    before the lock, so a slow store cannot hold the workspace."""
    workspace, alice, _, _, _, _ = await a_file(test_session, test_client)
    backend = get_backend()
    order: list[str] = []
    digest = "ab" * 32

    async def holds(asked: str) -> bool:
        order.append("blob store")
        return asked == digest

    real_lock = wsfs_main.Positions.lock

    async def lock(*args, **kwargs):
        order.append("lock")
        return await real_lock(*args, **kwargs)

    monkeypatch.setattr(backend.blobs, "holds", holds)
    monkeypatch.setattr(wsfs_main.Positions, "lock", lock)

    picture = BinaryBody(hash=digest, mime="image/png", size=4)
    request = Create(
        transaction=mint(), id=uuid4(), type=Type.FILE, name="picture.png", parent=None, content=picture
    )
    async with backend.registry.visit(workspace.id) as controller:
        outcome = await controller.submit(lambda: wsfs_main.apply_within(backend, controller, alice.id, request))
    assert not outcome.response.rejected, outcome.response
    assert order == ["blob store", "lock"]

    # And a file the server places, as every student's starter files are.
    order.clear()
    placement = await wsfs_main.place(
        workspace=workspace.id, files={"placed.png": picture}, user=alice.id, warm=False
    )
    assert placement.files and not placement.refused_paths
    assert order == ["blob store", "lock"]


async def test_a_connection_is_given_back_before_a_file_s_bytes_are_asked_for(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    """The blob store is a network call in production, and the pool has no
    overflow: a slow store must not use up everybody's connections."""
    _, _, alices, entry, version, at = await a_file(test_session, test_client)
    picture = b"a picture"
    digest = digest_of(picture)
    stored = await test_client.put(f"{at}/blobs/{digest}", headers=alices, content=picture)
    assert stored.is_success, stored.text
    write = a_write(entry, version, "")
    write["content"] = {"type": "binary", "hash": digest, "mime": "image/png", "size": len(picture)}
    answer = await test_client.post(f"{at}/transactions", headers=alices, json=write)
    assert answer.json()["rejected"] is False, answer.text

    backend = get_backend()
    open_connections = 0
    held: list[int] = []

    def taken(*_: Any) -> None:
        nonlocal open_connections
        open_connections += 1

    def given_back(*_: Any) -> None:
        nonlocal open_connections
        open_connections -= 1

    real_stream = backend.blobs.stream

    async def stream(asked: str) -> Any:
        held.append(open_connections)
        return await real_stream(asked)

    monkeypatch.setattr(backend.blobs, "stream", stream)
    engine = backend.database.engine.sync_engine
    event.listen(engine, "checkout", taken)
    event.listen(engine, "checkin", given_back)
    try:
        read = await test_client.get(f"{at}/entries/{entry}/content", headers=alices)
    finally:
        event.remove(engine, "checkout", taken)
        event.remove(engine, "checkin", given_back)
    assert read.content == picture
    assert held == [0]
