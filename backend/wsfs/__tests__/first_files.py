"""A new workspace's first files, created as one batch.

Opening an activity for the first time gives the student its starter files,
and a class does that within a minute. `service.create_first` writes them all
in the statements one file would take. It writes the rows itself, beside the
path every other change goes through, so what is held here is that nobody can
tell: every row of every table, and every event, is what the same files
created one by one leave.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlalchemy.event import listen, remove
from sqlmodel import SQLModel, col, select

from conftest import TestActivity, TestSession
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs import place as placing
from wsfs import service
from wsfs.backend import get_backend
from wsfs.contract import BinaryBody, Refusal
from wsfs.controller import StreamItem
from wsfs.main import place
from wsfs.stream import CommittedEvent
from wsfs.text import digest_of


@dataclass(frozen=True)
class _Work:
    id: UUID
    owner: UUID


async def _workspace(session: TestSession, activity: TestActivity) -> _Work:
    await create_tables_for_models(session, User, Workspace, WorkspaceSubscription, *wsfs.TABLES)
    owner = await User(email=f"first-files-{uuid4().hex}@example.edu").create(session)
    workspace = await Workspace(name="default", user_id=owner.id, activity_id=activity.id).create(session)
    return _Work(workspace.id, owner.id)


async def _one_by_one(*_: object) -> None:
    """`service.create_first`, for a workspace it will not do: each file is
    then adjudicated, as every other change is."""
    return None


async def _place(workspace: _Work, files: dict[str, placing.Content], source: UUID | None = None):
    return await place(
        workspace=workspace.id, files=files, user=workspace.owner, overwrite=False, copied_from=source, warm=False
    )


async def _rows_of(session: TestSession, workspace: _Work, paths: dict[UUID, str]) -> dict[str, list[str]]:
    """Every row of every table of the file system that is about this
    workspace, with what no two workspaces share put as what it stands for:
    an entry as its path, a transaction as the path it made."""
    names = await session.exec(select(wsfs.Name).where(col(wsfs.Name.entry_id).in_(list(paths))))
    made = {row.id: f"the create of {paths[row.entry_id]}" for row in names.all()}
    stands_for: dict[object, str] = {
        **paths, **made, workspace.id: "this workspace", workspace.owner: "its owner",
    }

    def read(model: type[SQLModel], row: SQLModel) -> str:
        values: dict[str, object] = {}
        for name in model.model_fields:
            value = getattr(row, name)
            if isinstance(value, datetime):
                value = "a time"
            elif isinstance(value, UUID):
                value = stands_for.get(value, "an id of its own" if name == "id" else str(value))
            values[name] = value
        return json.dumps(values, sort_keys=True, default=str)

    return {
        model.__name__: sorted([read(model, row) for row in await _all(session, model, paths, workspace.id)])
        for model in wsfs.TABLES
    }


async def _all(session: TestSession, model: type[SQLModel], paths: dict[UUID, str], workspace: UUID):
    columns = model.__table__.columns  # type: ignore[attr-defined]
    if "entry_id" in columns:
        found = select(model).where(columns["entry_id"].in_(list(paths)))
    elif "workspace_id" in columns:
        found = select(model).where(columns["workspace_id"] == workspace)
    elif "target_workspace_id" in columns:
        found = select(model).where(columns["target_workspace_id"] == workspace)
    else:
        return []  # shared texts, asked about below; and what no file has a row in
    return list((await session.exec(found)).all())


def _shape(events: list[CommittedEvent], paths: dict[UUID, str]) -> list[str]:
    """The events, with an entry put as its path, the transaction as the
    create it is, and what no two workspaces share left out."""
    unshared = {"at", "accepted_at", "minted_at", "user"}

    def read(value: object, transaction: str) -> object:
        if isinstance(value, dict):
            return {key: read(part, transaction) for key, part in value.items() if key not in unshared}
        if value == transaction:
            return "its create"
        return {str(entry): path for entry, path in paths.items()}.get(str(value), value)

    return [
        json.dumps(
            [item.position, read(item.event.model_dump(mode="json"), str(item.event.transaction))], sort_keys=True
        )
        for item in events
    ]


def _board(picture: bytes) -> str:
    return json.dumps({"assets": [{"src": f"asset:wsfs-{hashlib.sha256(picture).hexdigest()}"}]})


async def test_first_files_are_stored_as_the_same_files_created_one_by_one_are(
    test_session: TestSession, test_activity: TestActivity, monkeypatch: pytest.MonkeyPatch
):
    """Rows, positions, heads, shared texts, pictures and events."""
    source = await _workspace(test_session, test_activity)
    picture = f"a picture {uuid4()}".encode()
    digest, data = hashlib.sha256(picture).hexdigest(), f"data {uuid4()}".encode()
    data_digest = hashlib.sha256(data).hexdigest()
    backend = get_backend()
    assert await backend.blobs.store(data_digest, data)
    test_session.add(
        wsfs.LooseBlob(
            workspace_id=source.id, user_id=source.owner, hash=digest,
            purpose="board", size=len(picture), mime="image/png",
        )
    )
    await test_session.commit()
    said_twice = f"# {uuid4()}\nprint('café')\n"
    files: dict[str, placing.Content] = {
        "main.py": said_twice,
        "week1/again.py": said_twice,
        "week1/deeper/empty.txt": "",
        "week1/deeper/data.bin": BinaryBody(hash=data_digest, size=len(data), mime="application/octet-stream"),
        "work.board": _board(picture),
        "a/b/c/d.md": "# D\n",
    }

    stored: list[dict[str, list[str]]] = []
    told: list[list[str]] = []
    replayed: list[list[str]] = []
    for at_once in (True, False):
        workspace = await _workspace(test_session, test_activity)
        queue: asyncio.Queue[StreamItem] = asyncio.Queue()
        await backend.registry.acquire_stream(workspace.id, queue)
        with monkeypatch.context() as patched:
            batches: list[object] = []
            if at_once:
                create_first = service.create_first

                async def noted(*arguments: Any) -> object:
                    batches.append(await create_first(*arguments))
                    return batches[-1]

                patched.setattr(service, "create_first", noted)
            else:
                patched.setattr(service, "create_first", _one_by_one)
            placement = await _place(workspace, files, source.id)
        assert placement.complete
        assert len(batches) == at_once and None not in batches, "the batch is what is being compared"
        await backend.registry.release_stream(workspace.id, queue)
        paths = {entry.entry: entry.path for entry in placement.entries}
        assert len(paths) == 6 + 5
        stored.append(await _rows_of(test_session, workspace, paths))
        events = [queue.get_nowait() for _ in range(queue.qsize())]
        told.append(_shape([event for event in events if isinstance(event, CommittedEvent)], paths))
        replayed.append(_shape(await backend.schema.stream.since(test_session, workspace.id, 0), paths))

    batch, singles = stored
    assert batch == singles
    assert told[0] == told[1] == replayed[0] == replayed[1]
    assert len(told[0]) == 6 + 5
    assert len(batch["Entry"]) == len(batch["Head"]) == len(batch["Name"]) == 6 + 5
    assert len(batch["TextContent"]) == 5 and len(batch["BlobContent"]) == 1
    assert len(batch["LooseBlob"]) == 1, "the picture the board names came along"
    assert batch["TextContentCache"] == [], "a create anchors nothing"
    assert ['"position": 11' in head for head in batch["WorkspaceHead"]] == [True]
    texts = await test_session.exec(
        select(wsfs.SharedText).where(col(wsfs.SharedText.digest) == digest_of(said_twice))
    )
    assert [text.content for text in texts.all()] == [said_twice]


async def test_what_a_first_file_costs_does_not_grow_with_how_many_there_are(
    test_session: TestSession, test_activity: TestActivity
):
    engine = get_backend().database.engine.sync_engine
    placing_now = ContextVar("placing_now", default=False)
    statements: list[str] = []

    def count(connection: Any, cursor: Any, statement: str, *rest: Any) -> None:
        if placing_now.get():
            statements.append(statement)

    async def statements_for(files: int) -> int:
        workspace = await _workspace(test_session, test_activity)
        token = placing_now.set(True)
        listen(engine, "before_cursor_execute", count)
        try:
            await _place(workspace, {f"part{number}.py": f"part = {number} # {uuid4()}\n" for number in range(files)})
        finally:
            remove(engine, "before_cursor_execute", count)
            placing_now.reset(token)
        asked = len(statements)
        statements.clear()
        return asked

    few, many = await statements_for(2), await statements_for(20)
    assert few == many, "a class of thirty waits for this thirty times"


async def test_first_files_one_of_which_is_refused_are_judged_one_by_one(
    test_session: TestSession, test_activity: TestActivity
):
    """The batch only takes what is plainly fine. What it leaves is refused
    for the reason it always was, and the rest still lands."""
    workspace = await _workspace(test_session, test_activity)
    too_deep = "/".join(["d"] * (service.MOST_NESTING + 1)) + "/x.py"
    never_stored = BinaryBody(hash=hashlib.sha256(uuid4().bytes).hexdigest(), size=3, mime="image/png")
    placement = await _place(workspace, {"main.py": "1\n", too_deep: "2\n", "lost.png": never_stored})
    assert {refused.path: refused.reason for refused in placement.refused_paths} == {
        too_deep: Refusal.CREATE_REFUSED,
        "lost.png": Refusal.BYTES_NEVER_STORED,
    }
    assert "main.py" in {entry.path for entry in placement.entries}


async def test_a_workspace_something_has_happened_in_is_not_given_a_batch(
    test_session: TestSession, test_activity: TestActivity
):
    """Its names may be taken, and its positions have begun."""
    workspace = await _workspace(test_session, test_activity)
    await _place(workspace, {"main.py": "mine\n"})
    placement = await _place(workspace, {"main.py": "theirs\n", "new.py": "2\n"})
    assert [(refused.path, refused.reason) for refused in placement.refused_paths] == [
        ("main.py", Refusal.PATH_OCCUPIED)
    ]
    assert [entry.path for entry in placement.entries] == ["new.py"]


async def test_the_text_of_a_file_just_given_is_in_hand(
    test_session: TestSession, test_activity: TestActivity
):
    """Read by the person it was given to a moment later, and by their room.
    What is in hand is what the stored rows say, at the version they say it."""
    backend = get_backend()
    workspace = await _workspace(test_session, test_activity)
    files: dict[str, placing.Content] = {"main.py": f"café = 1 # {uuid4()}\n", "week1/empty.txt": ""}
    placement = await _place(workspace, files)
    engine = backend.database.engine.sync_engine
    statements: list[str] = []

    def count(connection: Any, cursor: Any, statement: str, *rest: Any) -> None:
        statements.append(statement)

    nodes = {node.id: node for node in await backend.schema.tree.nodes(test_session, workspace.id)}
    for entry in placement.entries:
        content = nodes[entry.entry].content
        if content is None:
            continue
        stored = await backend.schema.text.at(test_session, entry.entry, content.position)
        listen(engine, "before_cursor_execute", count)
        try:
            in_hand = await backend.schema.text.read_committed(test_session, entry.entry, content.position)
        finally:
            remove(engine, "before_cursor_execute", count)
        assert in_hand == stored == files[entry.path]
    assert statements == []


async def test_text_that_was_not_committed_is_not_kept(
    test_session: TestSession, test_activity: TestActivity, monkeypatch: pytest.MonkeyPatch
):
    kept: list[object] = []
    monkeypatch.setattr(type(get_backend().schema.text), "keep_committed", lambda *arguments: kept.append(arguments))

    async def fail(*_: object, **__: object) -> None:
        raise RuntimeError("the picture rows could not be written")

    monkeypatch.setattr(placing, "carry_loose_blobs", fail)
    workspace = await _workspace(test_session, test_activity)
    with pytest.raises(RuntimeError):
        await _place(workspace, {"main.py": "1\n"}, workspace.id)
    assert kept == []
    assert await get_backend().schema.tree.nodes(test_session, workspace.id) == []
