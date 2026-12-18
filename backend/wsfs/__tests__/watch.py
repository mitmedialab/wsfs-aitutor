"""Files the app acts on once a write to them commits (`watch.py`).

- a write to the watched file sets off its watch, after the commit, and the
  version takes effect;
- a version with problems changes nothing (what its watch did is rolled
  back), keeps the version before in effect, and says what is wrong; a note
  that doesn't block is said, and the version takes effect;
- the file can't be deleted, renamed or moved, and other files can;
- other kinds of workspace, and other files, set nothing off;
- a write nobody was watching is caught up at start;
- the route tells an editor where the file stands, with its schema.

A stand-in watch, on a course's own files, copies `name` from the file onto
the course, so there is something to roll back. Every name is made up.
"""

from __future__ import annotations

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
from wsfs.contract import Move, Refusal, Rename
from wsfs.controller import WorkspaceController
from wsfs.minted import mint
from wsfs.watch import Problem, Watch, Watcher

UNIQUE = uuid4().hex[:8]

SCHEMA = {"type": "object", "properties": {"name": {"type": "string", "title": "Name"}}}


async def _named(session: AsyncSession, workspace_id: UUID, text: str | None) -> list[Problem]:
    if text is None:
        return [Problem(where="", what="There's no such file.")]
    try:
        said = json.loads(text)
    except ValueError:
        return [Problem(where="", what="This isn't JSON.")]
    workspace = await session.get(Workspace, workspace_id)
    assert workspace is not None and workspace.course_id is not None
    course = await session.get(Course, workspace.course_id)
    assert course is not None
    course.name = said["name"]
    session.add(course)
    await session.flush()
    if said.get("refuse"):
        return [Problem(where="/refuse", what="Not this one.")]
    if said.get("note"):
        return [Problem(where="/note", what="Noted.", blocks=False)]
    return []


WATCH = Watch(kind="course", name="course.json", apply=_named, schema=SCHEMA)


@pytest.fixture
async def watcher() -> AsyncIterator[Watcher]:
    """The backend's watcher, watching `WATCH` and checking at once."""
    watching = get_backend().watcher
    before = (watching.watches, watching.settle_seconds)
    watching.watches, watching.settle_seconds = (WATCH,), 0.0
    try:
        yield watching
    finally:
        await watching.settled()
        watching.watches, watching.settle_seconds = before


async def _course_files(session: TestSession):
    """A course's id, an instructor's, their header, and the course's files."""
    await tables(session)
    course, _, _ = await a_course(session)
    staff, header = await someone(session, (course, "instructor"))
    files = await filesystems.made(session, "course", course_id=course.id)
    return course.id, staff.id, header, files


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
    await watcher.settled()
    assert await _name_of(test_session, course) == _called("Rivers")
    first = await _state(watcher, files)
    assert first.current is not None
    assert (first.looked_at, first.in_effect, first.problems) == (first.current, first.current, [])

    # Its watch renames the course, then answers a problem: rolled back.
    await wsfs.place(
        workspace=files, files={"course.json": _said("Deltas", refuse=True)}, user=staff, warm=False
    )
    await watcher.settled()
    assert await _name_of(test_session, course) == _called("Rivers")
    refused = await _state(watcher, files)
    assert refused.looked_at == refused.current != first.current
    assert refused.in_effect == first.current
    assert refused.problems == [Problem(where="/refuse", what="Not this one.")]

    # A note that doesn't block: in effect, and said.
    await wsfs.place(workspace=files, files={"course.json": _said("Estuaries", note=True)}, user=staff, warm=False)
    await watcher.settled()
    assert await _name_of(test_session, course) == _called("Estuaries")
    noted = await _state(watcher, files)
    assert noted.in_effect == noted.current
    assert noted.problems == [Problem(where="/note", what="Noted.", blocks=False)]

    await wsfs.place(workspace=files, files={"course.json": "{not json"}, user=staff, warm=False)
    await watcher.settled()
    assert (await _state(watcher, files)).problems == [Problem(where="", what="This isn't JSON.")]

    await wsfs.place(workspace=files, files={"course.json": _said("Deltas")}, user=staff, warm=False)
    await watcher.settled()
    assert await _name_of(test_session, course) == _called("Deltas")
    fixed = await _state(watcher, files)
    assert (fixed.in_effect, fixed.problems) == (fixed.current, [])


async def test_other_files_and_other_kinds_set_nothing_off(
    test_session: TestSession, watcher: Watcher
):
    course, staff, _, files = await _course_files(test_session)
    activity = await filesystems.made(test_session, "activity", course_event_id=(await a_course(test_session))[1].id)

    await wsfs.place(workspace=files, files={"notes.md": "# Notes"}, user=staff, warm=False)
    await wsfs.place(workspace=activity, files={"course.json": _said("Elsewhere")}, user=staff, warm=False)
    await watcher.settled()
    assert await _name_of(test_session, course) != _called("Elsewhere")
    # Looked at, and found no such file: said so, nothing in effect.
    state = await _state(watcher, files)
    assert (state.current, state.in_effect) == (None, None)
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
    await watcher.settled()

    assert await wsfs.remove(workspace=files, path="course.json", user=staff) == Refusal.PINNED

    async with get_backend().database.session() as session:
        tree = get_backend().schema.tree
        pinned = await tree.at_root(session, files, "course.json")
        folder = await tree.at_root(session, files, "week-1")
    assert pinned is not None and folder is not None
    for request in (
        Rename(transaction=mint(), id=pinned.id, name="renamed.json", name_version=pinned.name_version),
        Move(
            transaction=mint(),
            id=pinned.id,
            name="course.json",
            name_version=pinned.name_version,
            parent=folder.id,
            parent_version=pinned.parent_version,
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
    await watcher.settled()
    assert await _name_of(test_session, course) != _called("Missed")

    watcher.watches = (WATCH,)
    await watcher.reconcile()
    assert await _name_of(test_session, course) == _called("Missed")
    looked = await _state(watcher, files)
    assert looked.in_effect == looked.current is not None


async def test_the_route_says_where_each_watched_file_stands(
    test_session: TestSession, test_client: TestClient, watcher: Watcher
):
    _, staff, header, files = await _course_files(test_session)
    await wsfs.place(workspace=files, files={"course.json": _said("Streams", refuse=1)}, user=staff, warm=False)
    await watcher.settled()

    response = await test_client.get(f"/wsfs/workspaces/{files}/watched", headers=header)
    assert response.status_code == 200, response.text
    (state,) = response.json()
    assert state["name"] == "course.json"
    assert state["schema"] == SCHEMA
    assert state["in_effect"] is None
    assert state["looked_at"] == state["current"]
    assert state["problems"] == [{"where": "/refuse", "what": "Not this one.", "blocks": True}]


def test_a_listener_that_raises_does_not_undo_the_write():
    """The commit stands whatever a listener does: it is told after."""
    import asyncio

    from wsfs.stream import Positions

    def broken(*_):
        raise RuntimeError("listener")

    async def write():
        return "written", [object()]

    controller = WorkspaceController(mint(), Positions(0), broken)
    assert asyncio.run(controller.submit(write)) == "written"  # type: ignore[arg-type]
