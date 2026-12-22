"""Files the app acts on once a write to them commits (`watch.py`).

- a write to the watched file sets off its watch, after the commit, and the
  version takes effect;
- a version with problems changes nothing (what its watch did is rolled
  back), keeps the version before in effect, and says what is wrong; a note
  that doesn't block is said, and the version takes effect;
- the file can't be deleted, renamed or moved, and other files can;
- other kinds of workspace, and other files, set nothing off;
- a write nobody was watching is caught up at start;
- the route tells an editor where the file stands, with its title, its
  schema and the schema's hash, and who saved each version it names;
- every check that changes where a file stands is told to the workspace's
  open streams, in order, without the schema; a stream that opens later is
  told where each file stands as it starts.

A stand-in watch, on a course's own files, copies `name` from the file onto
the course, so there is something to roll back. Every name is made up.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
from collections.abc import AsyncIterator
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.workspace import Workspace
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables
from wsfs import main as wsfs
from wsfs.backend import get_backend
from wsfs import backend as wsfs_backend
from wsfs.contract import Move, Refusal, Rename
from wsfs.controller import Notice, StreamItem, WorkspaceController
from wsfs.minted import mint
from wsfs.watch import WATCHED_STATE, Problem, Watch, Watcher, WatchedState, schema_hash

UNIQUE = uuid4().hex[:8]

SCHEMA = {"type": "object", "properties": {"name": {"type": "string", "title": "Name"}}}


async def _named(session: AsyncSession, workspace_id: UUID, text: str | None) -> list[Problem]:
    if text is None:
        return [Problem(where="", what="There's no such file.")]
    try:
        course_settings = json.loads(text)
    except ValueError:
        return [Problem(where="", what="This isn't JSON.")]
    workspace = await session.get(Workspace, workspace_id)
    assert workspace is not None and workspace.course_id is not None
    course = await session.get(Course, workspace.course_id)
    assert course is not None
    course.name = course_settings["name"]
    session.add(course)
    await session.flush()
    if course_settings.get("refuse"):
        return [Problem(where="/refuse", what="Not this one.")]
    if course_settings.get("note"):
        return [Problem(where="/note", what="Noted.", blocks=False)]
    return []


WATCH = Watch(kind="course", name="course.json", title="Course name", apply=_named, schema=SCHEMA)


@pytest.fixture
async def watcher() -> AsyncIterator[Watcher]:
    """The backend's watcher, watching `WATCH` and checking at once."""
    backend_watcher = get_backend().watcher
    before = (backend_watcher.watches, backend_watcher.settle_seconds)
    backend_watcher.watches, backend_watcher.settle_seconds = (WATCH,), 0.0
    try:
        yield backend_watcher
    finally:
        await backend_watcher.wait_until_settled()
        backend_watcher.watches, backend_watcher.settle_seconds = before


async def _course_files(session: TestSession):
    """A course's id, an instructor's, their header, and the course's files."""
    await tables(session)
    course, _, _ = await a_course(session)
    staff, header = await someone(session, (course, "instructor"))
    files = await filesystems.ensure_workspace(session, "course", course_id=course.id)
    return course.id, staff.id, header, files


async def _email_of(session: TestSession, user_id: UUID) -> str:
    from database.models.user import User

    user = await session.get(User, user_id)
    assert user is not None
    return user.email


def _said(name: str, **more: object) -> str:
    """The file's text, naming the course `name`, made unique: course names
    are unique across the database every test shares."""
    return json.dumps({"name": f"{name} {UNIQUE}", **more})


def _called(name: str) -> str:
    return f"{name} {UNIQUE}"


async def _name_of(session: TestSession, course_id: UUID) -> str:
    session.expire_all()
    course = await session.get(Course, course_id)
    assert course is not None
    return course.name


async def _state(watcher: Watcher, workspace_id: UUID):
    async with watcher.database.session() as session:
        (state,) = await watcher.states(session, workspace_id)
    return state


async def test_a_write_to_the_file_takes_effect_and_a_bad_one_changes_nothing(
    test_session: TestSession, watcher: Watcher
):
    course, staff, _, files = await _course_files(test_session)

    await wsfs.place(workspace=files, files={"course.json": _said("Rivers")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) == _called("Rivers")
    first = await _state(watcher, files)
    assert first.current is not None and first.checked_version is not None and first.in_effect is not None
    assert (first.checked_version.version, first.in_effect.version, first.problems) == (first.current, first.current, [])

    # Its watch renames the course, then answers a problem: rolled back.
    await wsfs.place(
        workspace=files, files={"course.json": _said("Deltas", refuse=True)}, user=staff, warm=False
    )
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) == _called("Rivers")
    refused_state = await _state(watcher, files)
    assert refused_state.checked_version is not None and refused_state.in_effect is not None
    assert refused_state.checked_version.version == refused_state.current != first.current
    assert refused_state.in_effect.version == first.current
    assert refused_state.problems == [Problem(where="/refuse", what="Not this one.")]

    # A note that doesn't block: in effect, and said.
    await wsfs.place(workspace=files, files={"course.json": _said("Estuaries", note=True)}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) == _called("Estuaries")
    noted_state = await _state(watcher, files)
    assert noted_state.in_effect is not None and noted_state.in_effect.version == noted_state.current
    assert noted_state.problems == [Problem(where="/note", what="Noted.", blocks=False)]

    await wsfs.place(workspace=files, files={"course.json": "{not json"}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert (await _state(watcher, files)).problems == [Problem(where="", what="This isn't JSON.")]

    await wsfs.place(workspace=files, files={"course.json": _said("Deltas")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) == _called("Deltas")
    fixed_state = await _state(watcher, files)
    assert fixed_state.in_effect is not None
    assert (fixed_state.in_effect.version, fixed_state.problems) == (fixed_state.current, [])


async def test_other_files_and_other_kinds_set_nothing_off(
    test_session: TestSession, watcher: Watcher
):
    course, staff, _, files = await _course_files(test_session)
    activity = await filesystems.ensure_workspace(test_session, "activity", activity_id=(await a_course(test_session))[1].id)

    await wsfs.place(workspace=files, files={"notes.md": "# Notes"}, user=staff, warm=False)
    await wsfs.place(workspace=activity, files={"course.json": _said("Elsewhere")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) != _called("Elsewhere")
    # Looked at, and found no such file: said so, nothing in effect.
    state = await _state(watcher, files)
    assert (state.current, state.checked_version, state.in_effect) == (None, None, None)
    assert state.problems == [Problem(where="", what="There's no such file.")]
    async with watcher.database.session() as session:
        assert await watcher.states(session, activity) == []


async def test_the_file_cant_be_deleted_renamed_or_moved_and_others_can(
    test_session: TestSession, test_client: TestClient, watcher: Watcher
):
    _, staff, header, files = await _course_files(test_session)
    await wsfs.place(
        workspace=files,
        files={"course.json": _said("Rivers"), "notes.md": "# Notes", "week-1/a.md": "a"},
        user=staff,
        warm=False,
    )
    await watcher.wait_until_settled()

    assert await wsfs.remove(workspace=files, path="course.json", user=staff) == Refusal.PINNED

    async with get_backend().database.session() as session:
        tree = get_backend().schema.tree
        pinned_node = await tree.at_root(session, files, "course.json")
        folder = await tree.at_root(session, files, "week-1")
    assert pinned_node is not None and folder is not None
    for request in (
        Rename(transaction=mint(), id=pinned_node.id, name="renamed.json", name_version=pinned_node.name_version),
        Move(
            transaction=mint(),
            id=pinned_node.id,
            name="course.json",
            name_version=pinned_node.name_version,
            parent=folder.id,
            parent_version=pinned_node.parent_version,
        ),
    ):
        response = await test_client.post(
            f"/wsfs/workspaces/{files}/transactions",
            headers=header,
            json=request.model_dump(mode="json"),
        )
        assert response.status_code == 409, response.text
        assert response.json()["reason"] == Refusal.PINNED

    # Its text may still be written; other files go as ever.
    await wsfs.place(workspace=files, files={"course.json": _said("Deltas")}, user=staff, warm=False)
    assert await wsfs.remove(workspace=files, path="notes.md", user=staff) is None


async def test_a_write_nobody_watched_is_caught_up_at_start(test_session: TestSession, watcher: Watcher):
    course, staff, _, files = await _course_files(test_session)
    watcher.watches = ()
    await wsfs.place(workspace=files, files={"course.json": _said("Missed")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert await _name_of(test_session, course) != _called("Missed")

    watcher.watches = (WATCH,)
    await watcher.reconcile()
    assert await _name_of(test_session, course) == _called("Missed")
    caught_up_state = await _state(watcher, files)
    assert caught_up_state.in_effect is not None and caught_up_state.in_effect.version == caught_up_state.current is not None


async def test_the_route_says_where_each_watched_file_stands(
    test_session: TestSession, test_client: TestClient, watcher: Watcher
):
    _, staff, header, files = await _course_files(test_session)
    email = await _email_of(test_session, staff)
    await wsfs.place(workspace=files, files={"course.json": _said("Streams", refuse=1)}, user=staff, warm=False)
    await watcher.wait_until_settled()

    response = await test_client.get(f"/wsfs/workspaces/{files}/watched", headers=header)
    assert response.status_code == 200, response.text
    (state,) = response.json()
    assert (state["name"], state["title"]) == ("course.json", "Course name")
    assert state["schema"] == SCHEMA
    assert state["schema_hash"] == schema_hash(SCHEMA) is not None
    assert state["in_effect"] is None and state["in_effect_since"] is None
    assert state["checked_version"]["version"] == state["current"]
    assert state["checked_version"]["saved_by"] == email and state["checked_version"]["saved_at"] is not None
    assert state["checked_at"] is not None
    assert state["problems"] == [{"where": "/refuse", "what": "Not this one.", "blocks": True}]

    # Fixed: in effect since it was checked, saved by whoever saved it.
    await wsfs.place(workspace=files, files={"course.json": _said("Streams")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    (state,) = (await test_client.get(f"/wsfs/workspaces/{files}/watched", headers=header)).json()
    assert state["in_effect"] == state["checked_version"]
    assert (state["in_effect"]["version"], state["in_effect"]["saved_by"]) == (state["current"], email)
    assert state["in_effect_since"] == state["checked_at"]


def _watched(items: list[StreamItem]) -> list[dict]:
    """The watched-file notices a stream's queue was given, in order."""
    return [item.payload for item in items if isinstance(item, Notice) and item.event == WATCHED_STATE]


async def _drained(queue: asyncio.Queue[StreamItem]) -> list[StreamItem]:
    items: list[StreamItem] = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


async def test_each_check_is_told_to_the_workspaces_open_streams(
    test_session: TestSession, watcher: Watcher
):
    """Applied, refused, applied again: each told as it is made, in that
    order, with no schema; a workspace with no stream open is told nothing,
    and a check that finds nothing new tells nothing."""
    _, staff, _, files = await _course_files(test_session)
    email = await _email_of(test_session, staff)
    registry = get_backend().registry
    queue: asyncio.Queue[StreamItem] = asyncio.Queue()
    _ = await registry.acquire_stream(files, queue)
    try:
        await wsfs.place(workspace=files, files={"course.json": _said("Brooks")}, user=staff, warm=False)
        await watcher.wait_until_settled()
        await wsfs.place(
            workspace=files, files={"course.json": _said("Creeks", refuse=True)}, user=staff, warm=False
        )
        await watcher.wait_until_settled()
        await wsfs.place(workspace=files, files={"course.json": _said("Creeks")}, user=staff, warm=False)
        await watcher.wait_until_settled()
        await watcher.check(files)  # nothing new: nothing told

        watched_items = _watched(await _drained(queue))
        assert len(watched_items) == 3
        applied_state, refused_state, again = (WatchedState.model_validate(payload) for payload in watched_items)
        assert all("schema" not in payload for payload in watched_items)
        assert {(state.name, state.title, state.schema_hash) for state in (applied_state, refused_state, again)} == {
            ("course.json", "Course name", schema_hash(SCHEMA))
        }
        assert applied_state.in_effect is not None and applied_state.checked_version == applied_state.in_effect
        assert (applied_state.in_effect.saved_by, applied_state.problems) == (email, [])
        assert refused_state.checked_version is not None and refused_state.checked_version != applied_state.checked_version
        assert refused_state.in_effect == applied_state.in_effect
        assert refused_state.problems == [Problem(where="/refuse", what="Not this one.")]
        assert again.in_effect is not None and again.in_effect == again.checked_version != refused_state.in_effect
        check_times = [state.checked_at for state in (applied_state, refused_state, again)]
        assert all(check_times) and check_times == sorted(check_times)  # pyright: ignore[reportArgumentType]
    finally:
        await registry.release_stream(files, queue)

    # Nobody listening: telling costs nothing and reaches nobody.
    await wsfs.place(workspace=files, files={"course.json": _said("Ponds")}, user=staff, warm=False)
    await watcher.wait_until_settled()
    assert queue.empty()


async def test_a_stream_says_where_each_file_stands_as_it_opens(
    test_session: TestSession,
    test_client: TestClient,
    watcher: Watcher,
    monkeypatch: pytest.MonkeyPatch,
):
    """A page that connects after a change still hears it: the route's
    stream, opened after a refused version, says so after its replay, as an
    event of its own name. The stream ends at its first heartbeat here, so
    the test can read all of it."""
    _, staff, header, files = await _course_files(test_session)
    await wsfs.place(workspace=files, files={"course.json": _said("Springs")}, user=staff, warm=False)
    # SETTLED BETWEEN THE TWO, or there may be no version in effect to keep:
    # the watcher checks whatever the file holds when it gets to it, so a
    # second write that commits before the first is read (a busy machine) is
    # the only one it ever checks, and that one is refused.
    await watcher.wait_until_settled()
    await wsfs.place(workspace=files, files={"course.json": _said("Wells", refuse=True)}, user=staff, warm=False)
    await watcher.wait_until_settled()

    at = f"/wsfs/workspaces/{files}"
    initialize_response = await test_client.post(f"{at}/initialize", headers=header, json={"outbox": []})
    assert initialize_response.status_code == 200, initialize_response.text

    async def gone(*_: object) -> bool:
        return False

    from main import app

    monkeypatch.setattr(wsfs, "still_reaches", gone)
    quick = dataclasses.replace(get_backend(), heartbeat_seconds=0.05)
    app.dependency_overrides[wsfs_backend.backend_dependency] = lambda: quick
    try:
        response = await asyncio.wait_for(
            test_client.get(f"{at}/stream", params={"token": initialize_response.json()["token"]}), timeout=10
        )
    finally:
        app.dependency_overrides.pop(wsfs_backend.backend_dependency, None)
    assert response.status_code == 200, response.text
    messages = [message for message in response.text.split("\n\n") if message]
    watched_messages = [message for message in messages if message.startswith(f"event: {WATCHED_STATE}\n")]
    assert len(watched_messages) == 1, messages
    state = WatchedState.model_validate(json.loads(watched_messages[0].split("data: ", 1)[1]))
    assert state.checked_version is not None and state.in_effect is not None
    assert state.checked_version.version == state.current != state.in_effect.version
    assert state.problems == [Problem(where="/refuse", what="Not this one.")]
    assert state.schema_ is None and state.schema_hash == schema_hash(SCHEMA)


def test_a_listener_that_raises_does_not_undo_the_write():
    """The commit stands whatever a listener does: it is told after."""
    import asyncio

    def broken(*_):
        raise RuntimeError("listener")

    async def write():
        return "written", [object()]

    controller = WorkspaceController(mint(), broken)
    assert asyncio.run(controller.submit(write)) == "written"  # type: ignore[arg-type]
