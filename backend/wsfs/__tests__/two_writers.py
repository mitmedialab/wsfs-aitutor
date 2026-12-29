"""Two processes writing one workspace: the database decides, not either of them.

Each `ControllerRegistry` below stands for one server process -- its own
controllers, its own in-process queue -- all writing the same file against the
same version at once. Without a lock between them, that ends with several writes
acknowledged at one position and a history that no longer folds. The workspace's
row lock (`stream.Positions.lock`) queues them: exactly one is applied, the rest
are refused as stale, no two rows share a position, and every version still reads.
"""

import asyncio
from uuid import uuid4

from sqlmodel import select

from conftest import TestClient, TestSession
from routes.__tests__.filesystems import a_course, created, someone, tables, work_of
from wsfs import models as wsfs
from wsfs import service
from wsfs.backend import get_backend
from wsfs.contract import Refusal, TextBody, Write
from wsfs.controller import ControllerRegistry
from wsfs.main import apply_within
from wsfs.minted import mint

PROCESSES = 6


async def test_two_processes_cannot_both_win_one_version(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    await tables(test_session)
    course, activity, _ = await a_course(test_session)
    alice, alices = await someone(test_session, (course, "student"))
    workspace = await work_of(test_session, alice, activity)
    at = f"/wsfs/workspaces/{workspace.id}"
    entry = uuid4()
    create = created(entry, "main.py")
    assert (await test_client.post(f"{at}/transactions", headers=alices, json=create)).status_code == 200
    backend = get_backend()

    real_cas = service._cas

    async def slow_cas(*args, **kwargs):
        answer = await real_cas(*args, **kwargs)
        await asyncio.sleep(0.2)  # widen the window between the check and the write
        return answer

    monkeypatch.setattr(service, "_cas", slow_cas)

    async def write_from(registry: ControllerRegistry, text: str):
        request = Write(
            transaction=mint(), id=entry, content_version=create["transaction"], content=TextBody(content=text)
        )
        async with registry.visit(workspace.id) as controller:
            return await controller.submit(lambda: apply_within(backend, controller, alice.id, request))

    registries = [backend.registry] + [
        ControllerRegistry(backend.database, backend.schema.stream) for _ in range(PROCESSES - 1)
    ]
    outcomes = await asyncio.gather(
        *(write_from(registry, f"from process {i}\n") for i, registry in enumerate(registries))
    )
    monkeypatch.setattr(service, "_cas", real_cas)

    applied = [outcome for outcome in outcomes if not outcome.response.rejected]
    refused = [outcome.response.reason for outcome in outcomes if outcome.response.rejected]  # type: ignore[union-attr]
    assert len(applied) == 1
    assert refused == [Refusal.ALREADY_WRITTEN] * (PROCESSES - 1)

    positions = (
        await test_session.exec(select(wsfs.TextContent.position).where(wsfs.TextContent.entry_id == entry))
    ).all()
    assert len(positions) == len(set(positions)) == 2

    # Every version still reads, the first included.
    first = await test_client.get(
        f"{at}/entries/{entry}/content", params={"content": create["transaction"]}, headers=alices
    )
    assert first.status_code == 200 and first.json()["content"] == "hello"
    now = await test_client.get(f"{at}/entries/{entry}/content", headers=alices)
    assert now.status_code == 200 and now.json()["content"].startswith("from process ")

    # The workspace's position is the database's, and it matches the logs.
    held = (
        await test_session.exec(
            select(wsfs.WorkspaceHead.position).where(wsfs.WorkspaceHead.workspace_id == workspace.id)
        )
    ).one()
    assert held == max(positions)


async def test_a_unique_position_per_entry_is_the_databases_rule(
    test_session: TestSession, test_client: TestClient
):
    """The tripwire behind the lock: even a row written around the choke point
    cannot take a position its entry already holds in that log."""
    from sqlalchemy.exc import IntegrityError

    await tables(test_session)
    course, activity, _ = await a_course(test_session)
    alice, alices = await someone(test_session, (course, "student"))
    workspace = await work_of(test_session, alice, activity)
    entry = uuid4()
    create = created(entry, "main.py")
    assert (
        await test_client.post(f"/wsfs/workspaces/{workspace.id}/transactions", headers=alices, json=create)
    ).status_code == 200
    test_session.add(
        wsfs.TextContent(
            id=mint(), entry_id=entry, user_id=alice.id, size=1, delta=[], position=1, origin=wsfs.Origin.WRITE
        )
    )
    try:
        await test_session.commit()
        raise AssertionError("a second text row at position 1 was accepted")
    except IntegrityError as refused:
        # For its position, and for nothing else that the row lacks.
        assert "ix_wsfs_text_content_entry_position" in str(refused), refused
        await test_session.rollback()


async def test_one_live_name_per_folder_is_the_databases_rule(
    test_session: TestSession, test_client: TestClient
):
    """Name uniqueness among live siblings was the controller's promise; the
    heads make it the database's, checked at commit."""
    from sqlalchemy.exc import IntegrityError

    await tables(test_session)
    course, activity, _ = await a_course(test_session)
    alice, alices = await someone(test_session, (course, "student"))
    workspace = await work_of(test_session, alice, activity)
    entry = uuid4()
    assert (
        await test_client.post(
            f"/wsfs/workspaces/{workspace.id}/transactions", headers=alices, json=created(entry, "main.py")
        )
    ).status_code == 200
    head = (await test_session.exec(select(wsfs.Head).where(wsfs.Head.entry_id == entry))).one()
    twin = uuid4()
    test_session.add(wsfs.Entry(id=twin, workspace_id=workspace.id, type=wsfs.Type.FILE))
    await test_session.flush()
    test_session.add(
        wsfs.Head(**{**head.model_dump(), "entry_id": twin, "name_version": mint(), "modified_version": mint()})
    )
    await test_session.flush()  # deferred: a unit of work may hold two for a moment
    try:
        await test_session.commit()
        raise AssertionError("two live main.py at the root were committed")
    except IntegrityError:
        await test_session.rollback()
