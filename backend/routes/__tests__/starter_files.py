"""Starter files: the server gives each workspace its activity's, once each,
and the page shows the markdown file their settings name above each.

Set through the admin route, which writes them into the activity's own files
(`/activity`) and names them in its settings, as the settings file does;
opened through `/workspace/default`, as the page does, and read back from
the workspace's own tree. The rule is in `routes/workspace/starter_files.py`.
"""

import asyncio
import hashlib
import json
import logging
from contextvars import ContextVar
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi import status
from sqlalchemy.event import listen, remove
from sqlmodel import col, select
from starlette.types import Message

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_activity import CourseActivity, ActivitySlug
from database.models.file_system import GivenStarterFile
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.roles import course_with_events, someone
from routes.__tests__.roles import tables as role_tables
from main import app
from routes import filesystems
from routes.workspace import starter_files
from utils.admission import OPENS_AN_ACTIVITY
from utils.base58 import encode_uuid
from wsfs import models as wsfs
from wsfs import place as placing
from wsfs.backend import get_backend
from database.models.course_activity import WorkspaceConfig
from llms.tutor import screen
from llms.tutor.contract import EditorView, ScreenFile, UserQuery
from llms.tutor.workspace import TutorView
from routes.dependencies import authorize_workspace_access
from routes import settings_files
from wsfs.main import place
from wsfs.minted import mint
from wsfs.tree import Node

PAST = -1


@pytest.fixture(autouse=True)
def warming(monkeypatch: pytest.MonkeyPatch) -> list[UUID]:
    """The files placement asked to have their rooms filled.

    Recorded rather than filled: a room filled in the background outlives the
    test that started it, and other tests count every room there is.
    """
    warm_requests: list[UUID] = []
    monkeypatch.setattr(starter_files, "warm_later", lambda _backend, entries: warm_requests.extend(entries))
    return warm_requests


async def _activity(session: TestSession, *, peer_to_peer: bool = False) -> tuple[Course, CourseActivity]:
    await role_tables(session)
    await create_tables_for_models(session, ActivitySlug, GivenStarterFile, *wsfs.TABLES)
    course, [event] = await course_with_events(session, PAST, peer_to_peer=peer_to_peer)
    return course, event


async def _set(client: TestClient, admin: dict[str, str], event: CourseActivity, files: dict[str, str]):
    """What an admin's Execute in the starter files panel sends."""
    answer = await client.post(
        "/admin/fs/starter_files",
        json={
            "activity_id": encode_uuid(event.id),
            "starter_files": {path: {"content": text} for path, text in files.items()},
        },
        headers=admin,
    )
    assert answer.status_code == status.HTTP_200_OK, answer.text
    return answer.json()


async def _open(client: TestClient, header: dict[str, str], event: CourseActivity) -> dict:
    answer = await client.get(
        "/workspace/default", params={"slug_or_activity_id": encode_uuid(event.id)}, headers=header
    )
    assert answer.status_code == status.HTTP_200_OK, answer.text
    return answer.json()


async def _tree(workspace: UUID) -> dict[str, Node]:
    backend = get_backend()
    async with backend.database.session() as session:
        nodes = await backend.schema.tree.nodes(session, workspace)
    return {placing.join_path(path): node for path, node in placing.held_paths(nodes).items()}


async def _files(workspace: UUID) -> dict[str, str | None]:
    """Every live path in the workspace, with its text; None for a folder."""
    backend = get_backend()
    files: dict[str, str | None] = {}
    async with backend.database.session() as session:
        for path, node in (await _tree(workspace)).items():
            files[path] = None if node.is_folder else await placing.text_of(backend.schema, session, node)
    return files


async def _act(client: TestClient, header: dict[str, str], workspace: UUID, **request: object) -> None:
    """One transaction, as the page sends it."""
    answer = await client.post(
        f"/wsfs/workspaces/{workspace}/transactions",
        json={"transaction": str(mint()), **request},
        headers=header,
    )
    assert answer.json()["rejected"] is False, answer.text


async def _activity_files(session: TestSession, event: CourseActivity) -> UUID:
    workspace = await filesystems.find(session, "activity", activity_id=event.id)
    assert workspace is not None
    return workspace


def _seen(node: Node) -> dict[str, str | None]:
    return {
        "name_version": str(node.name_version),
        "parent_version": str(node.parent_version),
        "deleted_version": str(node.deleted_version),
        "content_version": None if node.content_version is None else str(node.content_version),
    }


async def test_a_new_workspace_gets_every_starter_file_folders_included(
    test_client: TestClient, test_session: TestSession, warming: list[UUID]
):
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"notes.md": "# Notes\n", "week1/hello.py": "print('hi')\n"})

    workspace = await _open(test_client, student, event)

    assert workspace["new"] is True
    assert await _files(UUID(workspace["raw_workspace_id"])) == {
        "notes.md": "# Notes\n",
        "week1": None,
        "week1/hello.py": "print('hi')\n",
    }
    assert sorted(workspace["starter_files"], key=lambda f: f["path"]) == [
        {"path": "notes.md", "metadata_text": None},
        {"path": "week1/hello.py", "metadata_text": None},
    ], "paths and headers only: the text is already in the workspace"
    tree = await _tree(UUID(workspace["raw_workspace_id"]))
    assert sorted(warming) == sorted([tree["notes.md"].id, tree["week1/hello.py"].id])


async def test_a_class_opening_an_activity_reads_its_files_once(
    test_client: TestClient, test_session: TestSession
):
    """A class opens within a minute, and each open gives the same files.
    From the second student on, their text comes from memory, and an open
    asks once which files there are."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, first = await someone(test_session, (course, "student"))
    _, second = await someone(test_session, (course, "student"))
    given_files = {f"part{number}.py": f"part = {number}\n" for number in range(5)}
    await _set(test_client, admin, event, given_files)
    activity_files = str(await _activity_files(test_session, event))
    await _open(test_client, first, event)

    engine = get_backend().database.engine.sync_engine
    opening = ContextVar("opening", default=False)
    listings: list[str] = []
    reads_of_text: list[str] = []

    def count(connection: Any, cursor: Any, statement: str, parameters: Any, *rest: Any) -> None:
        if opening.get() and "wsfs_heads" in statement and activity_files in str(parameters):
            listings.append(statement)
        if opening.get() and "wsfs_text_cache" in statement and "SELECT" in statement:
            reads_of_text.append(statement)

    listen(engine, "before_cursor_execute", count)
    token = opening.set(True)
    try:
        workspace = await _open(test_client, second, event)
    finally:
        opening.reset(token)
        remove(engine, "before_cursor_execute", count)

    assert workspace["new"] is True
    assert await _files(UUID(workspace["raw_workspace_id"])) == given_files
    assert len(listings) == 1, listings
    assert reads_of_text == []


async def test_a_starter_file_an_admin_adds_later_reaches_existing_workspaces_on_their_next_open(
    test_client: TestClient, test_session: TestSession
):
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"main.py": "print(1)\n"})
    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])

    await _set(test_client, admin, event, {"main.py": "print(1)\n", "part2/extra.py": "print(2)\n"})
    assert "part2/extra.py" not in await _files(workspace), "nothing reaches a workspace until it opens"

    assert (await _open(test_client, student, event))["new"] is False
    assert await _files(workspace) == {
        "main.py": "print(1)\n",
        "part2": None,
        "part2/extra.py": "print(2)\n",
    }


async def test_a_starter_file_the_student_deleted_renamed_or_moved_does_not_come_back(
    test_client: TestClient, test_session: TestSession
):
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"a.py": "a\n", "b.py": "b\n", "c.py": "c\n"})
    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])

    tree = await _tree(workspace)
    await _act(test_client, student, workspace, op="delete", id=str(tree["a.py"].id), seen_versions=_seen(tree["a.py"]))
    await _act(
        test_client, student, workspace,
        op="rename", id=str(tree["b.py"].id), name="b2.py", name_version=str(tree["b.py"].name_version),
    )
    folder = mint()
    await _act(test_client, student, workspace, op="create", id=str(folder), type="folder", name="done", content=None)
    await _act(
        test_client, student, workspace,
        op="reparent", id=str(tree["c.py"].id), parent=str(folder), parent_version=str(tree["c.py"].parent_version),
    )

    await _open(test_client, student, event)
    await _open(test_client, student, event)

    assert await _files(workspace) == {"b2.py": "b\n", "done": None, "done/c.py": "c\n"}


async def test_a_students_own_file_at_a_starter_files_path_is_never_overwritten(
    test_client: TestClient, test_session: TestSession
):
    """Refused there, without an error, and recorded as given: deleting
    their own file later does not bring the starter file in."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])
    await _act(
        test_client, student, workspace,
        op="create", id=str(mint()), type="file", name="main.py", content={"type": "text", "content": "mine\n"},
    )

    await _set(test_client, admin, event, {"main.py": "print('starter')\n"})
    await _open(test_client, student, event)

    assert await _files(workspace) == {"main.py": "mine\n"}
    [given] = (
        await test_session.exec(select(GivenStarterFile).where(col(GivenStarterFile.workspace_id) == workspace))
    ).all()
    starter = (await _tree(await _activity_files(test_session, event)))["main.py"]
    assert given.source_entry_id == starter.id

    tree = await _tree(workspace)
    await _act(test_client, student, workspace, op="delete", id=str(tree["main.py"].id), seen_versions=_seen(tree["main.py"]))
    await _open(test_client, student, event)
    assert await _files(workspace) == {}


async def test_a_visitor_opening_someone_elses_workspace_places_nothing(
    test_client: TestClient, test_session: TestSession
):
    course, event = await _activity(test_session, peer_to_peer=True)
    _, admin = await someone(test_session, (course, "instructor"))
    owner, owners = await someone(test_session, (course, "student"))
    _, visitor = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"first.py": "1\n"})
    owners_workspace = await _open(test_client, owners, event)
    workspace = UUID(owners_workspace["raw_workspace_id"])
    share_response = await test_client.post("/workspace/share", json={"workspace_id": owners_workspace["workspace_id"]}, headers=owners)
    assert share_response.status_code == status.HTTP_204_NO_CONTENT, share_response.text

    await _set(test_client, admin, event, {"first.py": "1\n", "second.py": "2\n"})
    visit = await test_client.get(
        "/workspace/default/owner",
        params={"owner": encode_uuid(owner.id), "slug_or_activity_id": encode_uuid(event.id)},
        headers=visitor,
    )
    assert visit.status_code == status.HTTP_200_OK, visit.text
    assert {f["path"] for f in visit.json()["starter_files"]} == {"first.py", "second.py"}
    assert await _files(workspace) == {"first.py": "1\n"}

    await _open(test_client, owners, event)
    assert await _files(workspace) == {"first.py": "1\n", "second.py": "2\n"}


async def test_editing_a_starter_files_text_changes_no_workspace_already_given_it(
    test_client: TestClient, test_session: TestSession
):
    """Only a workspace not yet given it gets the new text."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, early = await someone(test_session, (course, "student"))
    _, late = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"main.py": "print('first draft')\n"})
    early_workspace = UUID((await _open(test_client, early, event))["raw_workspace_id"])

    actions = await _set(test_client, admin, event, {"main.py": "print('second draft')\n"})
    assert actions["actions"] == ["Updated main.py"]
    await _open(test_client, early, event)

    assert await _files(early_workspace) == {"main.py": "print('first draft')\n"}
    later = UUID((await _open(test_client, late, event))["raw_workspace_id"])
    assert await _files(later) == {"main.py": "print('second draft')\n"}


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _board(*pictures: bytes) -> str:
    """A whiteboard's text, as far as its pictures go."""
    return json.dumps({"assets": [{"src": f"asset:wsfs-{_digest(picture)}"} for picture in pictures]})


def _notebook(figure: bytes) -> str:
    held = {"image/png": {"digest": _digest(figure), "size": len(figure), "encoding": "base64"}}
    output = {"output_type": "display_data", "data": {"application/vnd.wsfs.asset+json": {"held": held}}}
    return json.dumps({"cells": [{"cell_type": "code", "source": "plot()", "outputs": [output]}]})


async def _keep(client: TestClient, header: dict[str, str], workspace: UUID, *pictures: bytes) -> None:
    """Pictures stored beside a workspace's files, as the page stores them."""
    for picture in pictures:
        answer = await client.put(
            f"/wsfs/workspaces/{workspace}/assets/{_digest(picture)}?purpose=board", headers=header, content=picture
        )
        assert answer.status_code == status.HTTP_200_OK, answer.text


async def _seen_picture(client: TestClient, header: dict[str, str], workspace: UUID, picture: bytes) -> bool:
    answer = await client.get(f"/wsfs/workspaces/{workspace}/blobs/{_digest(picture)}", headers=header)
    assert answer.status_code in (status.HTTP_200_OK, status.HTTP_404_NOT_FOUND), answer.text
    assert answer.status_code == status.HTTP_404_NOT_FOUND or answer.content == picture
    return answer.status_code == status.HTTP_200_OK


async def test_the_pictures_in_a_starter_file_are_seen_in_the_work_given_it(
    test_client: TestClient, test_session: TestSession
):
    """On a whiteboard and in a notebook. The bytes are stored once, and the
    work has one row for each picture, however often staff uploaded it and
    the student opens it."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    picture, figure, unused = (f"{name} {uuid4()}".encode() for name in ("picture", "figure", "unused"))
    await _set(test_client, admin, event, {"work.board": _board(picture), "lab/plot.ipynb": _notebook(figure)})
    activity = await _activity_files(test_session, event)
    await _keep(test_client, admin, activity, picture, picture, figure, unused)

    work = UUID((await _open(test_client, student, event))["raw_workspace_id"])
    await _open(test_client, student, event)

    assert await _seen_picture(test_client, student, work, picture)
    assert await _seen_picture(test_client, student, work, figure)
    assert not await _seen_picture(test_client, student, work, unused), "no starter file names it"
    kept = await test_session.exec(select(wsfs.LooseBlob.hash).where(col(wsfs.LooseBlob.workspace_id) == work))
    assert sorted(kept.all()) == sorted([_digest(picture), _digest(figure)])


async def test_a_starter_file_changed_or_made_again_comes_with_the_pictures_it_has_then(
    test_client: TestClient, test_session: TestSession
):
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, early = await someone(test_session, (course, "student"))
    _, late = await someone(test_session, (course, "student"))
    first, second, third = (f"{name} {uuid4()}".encode() for name in ("first", "second", "third"))
    await _set(test_client, admin, event, {"work.board": _board(first)})
    activity = await _activity_files(test_session, event)
    await _keep(test_client, admin, activity, first, second, third)
    early_work = UUID((await _open(test_client, early, event))["raw_workspace_id"])

    # Written over in `/activity`: whoever is given it from now on.
    await _set(test_client, admin, event, {"work.board": _board(second)})
    await _open(test_client, early, event)
    late_work = UUID((await _open(test_client, late, event))["raw_workspace_id"])
    assert await _seen_picture(test_client, late, late_work, second)
    assert await _seen_picture(test_client, early, early_work, first)
    assert not await _seen_picture(test_client, early, early_work, second)

    # Deleted there and made again: given again to work with the path free.
    held = (await _tree(activity))["work.board"]
    await _act(test_client, admin, activity, op="delete", id=str(held.id), seen_versions=_seen(held))
    await _set(test_client, admin, event, {"work.board": _board(third)})
    mine = (await _tree(early_work))["work.board"]
    await _act(test_client, early, early_work, op="delete", id=str(mine.id), seen_versions=_seen(mine))
    await _open(test_client, early, event)
    assert await _files(early_work) == {"work.board": _board(third)}
    assert await _seen_picture(test_client, early, early_work, third)


async def test_naming_a_picture_in_a_file_of_ones_own_does_not_make_it_readable(
    test_client: TestClient, test_session: TestSession
):
    """Only the server's copying brings a picture along: not a file somebody
    writes, whichever way it is sent, and not a starter file placed beside
    it. And it brings only what could be read where it copies from. `theirs`
    is another student's, which a starter file names too; `staffs` is in
    `/activity`, on no starter file the student has."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, other = await someone(test_session, (course, "student"))
    _, student = await someone(test_session, (course, "student"))
    theirs, staffs, given = (f"{name} {uuid4()}".encode() for name in ("theirs", "staffs", "given"))
    other_work = UUID((await _open(test_client, other, event))["raw_workspace_id"])
    await _keep(test_client, other, other_work, theirs)
    work = UUID((await _open(test_client, student, event))["raw_workspace_id"])

    async def assert_neither_is_seen() -> None:
        assert not await _seen_picture(test_client, student, work, theirs)
        assert not await _seen_picture(test_client, student, work, staffs)

    text = _board(theirs, staffs)
    await _act(
        test_client, student, work,
        op="create", id=str(mint()), type="file", name="typed.board", content={"type": "text", "content": text},
    )
    added = await test_client.post(f"/wsfs/workspaces/{work}/files", json={"files": {"added.board": text}}, headers=student)
    assert added.status_code == status.HTTP_200_OK and added.json()["refused_paths"] == [], added.text
    await assert_neither_is_seen()

    # Starter files are given now, one of them where the student's own file is.
    await _set(test_client, admin, event, {"work.board": _board(given, theirs), "typed.board": _board(staffs)})
    await _keep(test_client, admin, await _activity_files(test_session, event), staffs, given)
    await _open(test_client, student, event)
    assert (await _files(work))["typed.board"] == text, "refused there: the path is the student's"
    assert await _seen_picture(test_client, student, work, given)
    await assert_neither_is_seen()


async def test_giving_starter_files_asks_about_pictures_once_and_only_when_one_is_named(
    test_client: TestClient, test_session: TestSession
):
    """A class opens an activity together, so this is counted."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, plain = await someone(test_session, (course, "student"))
    _, pictured = await someone(test_session, (course, "student"))
    statements: list[str] = []

    def note(_connection: object, _cursor: object, statement: str, *_: object) -> None:
        if "wsfs_loose_blobs" in statement:
            statements.append(statement)

    engine = db.engine.sync_engine
    listen(engine, "before_cursor_execute", note)
    try:
        await _set(test_client, admin, event, {f"{n}.py": f"print({n})\n" for n in range(5)})
        await _open(test_client, plain, event)
        assert statements == []

        pictures = [f"{n} {uuid4()}".encode() for n in range(5)]
        await _set(test_client, admin, event, {f"{n}.board": _board(one) for n, one in enumerate(pictures)})
        await _keep(test_client, admin, await _activity_files(test_session, event), *pictures)
        statements.clear()
        work = UUID((await _open(test_client, pictured, event))["raw_workspace_id"])
        assert [statement.split()[0] for statement in statements] == ["SELECT", "INSERT"], statements
    finally:
        remove(engine, "before_cursor_execute", note)
    assert all([await _seen_picture(test_client, pictured, work, one) for one in pictures])


async def test_two_opens_at_once_give_each_starter_file_once(
    test_client: TestClient, test_session: TestSession, caplog: pytest.LogCaptureFixture
):
    """Two tabs: both answer, the files land once, each is recorded once, and
    neither logs a failure to place them."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])
    await _set(test_client, admin, event, {"main.py": "print(1)\n", "lib/util.py": "x = 1\n"})

    await asyncio.gather(_open(test_client, student, event), _open(test_client, student, event))

    assert await _files(workspace) == {"main.py": "print(1)\n", "lib": None, "lib/util.py": "x = 1\n"}
    given = (
        await test_session.exec(
            select(GivenStarterFile.source_entry_id).where(col(GivenStarterFile.workspace_id) == workspace)
        )
    ).all()
    assert len(given) == len(set(given)) == 2
    assert [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR] == []


async def test_an_open_never_waits_for_a_body(test_client: TestClient, test_session: TestSession):
    """Of a request that says one is coming and sends none. Only so many may be
    opening an activity at once (`utils.admission.OPENS_AT_ONCE`), and a few
    such connections would be everybody's turns."""
    course, event = await _activity(test_session)
    _, student = await someone(test_session, (course, "student"))
    answered: list[int] = []

    async def nothing_comes() -> Message:
        await asyncio.Event().wait()
        raise AssertionError("nothing came")

    async def send(message):
        if message["type"] == "http.response.start":
            answered.append(message["status"])

    promises = [(b"content-type", b"application/json"), (b"content-length", b"100")]
    signed_in = [(name.lower().encode(), value.encode()) for name, value in student.items()]
    async with asyncio.timeout(20):
        for method, headers in (("GET", signed_in), ("GET", []), ("POST", signed_in), ("POST", [])):
            await app(
                {
                    "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "scheme": "http",
                    "method": method, "path": OPENS_AN_ACTIVITY, "raw_path": OPENS_AN_ACTIVITY.encode(),
                    "query_string": f"slug_or_activity_id={encode_uuid(event.id)}".encode(),
                    "root_path": "", "headers": [*promises, *headers], "client": ("test", 1), "server": ("test", 80),
                },
                nothing_comes,
                send,
            )
    assert answered == [
        status.HTTP_200_OK, status.HTTP_401_UNAUTHORIZED,
        status.HTTP_405_METHOD_NOT_ALLOWED, status.HTTP_405_METHOD_NOT_ALLOWED,
    ]


async def test_starter_file_paths_no_workspace_could_hold_are_refused_when_set(
    test_client: TestClient, test_session: TestSession
):
    """Refused by the admin route rather than skipped at every open: an empty
    path, and a file asked to be a folder above another."""
    course, event = await _activity(test_session)
    _, admin = await someone(test_session, (course, "instructor"))
    for files in ({"": "x\n"}, {"a": "x\n", "a/b.py": "y\n"}):
        answer = await test_client.post(
            "/admin/fs/starter_files",
            json={
                "activity_id": encode_uuid(event.id),
                "starter_files": {path: {"content": text} for path, text in files.items()},
            },
            headers=admin,
        )
        assert answer.status_code == status.HTTP_400_BAD_REQUEST, answer.text
    workspace = await filesystems.find(test_session, "activity", activity_id=event.id)
    assert workspace is None or set(await _files(workspace)) <= {"settings.json"}
    assert (await CourseActivity.Get_Config(test_session, event.id) or WorkspaceConfig()).starter_files == []


async def test_a_starter_file_is_a_file_in_the_activity_named_in_its_settings(
    test_client: TestClient, test_session: TestSession
):
    """Staff may keep other files beside the starter files (instructions,
    say): only what the settings name is given, a folder named gives all of
    it, and a file renamed in `/activity` is still the one already given."""
    course, event = await _activity(test_session)
    staff, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"main.py": "print(1)\n"})
    activity = await _activity_files(test_session, event)
    await place(
        workspace=activity,
        files={"TUTOR.md": "Be brief.\n", "data/a.csv": "1\n", "data/b.csv": "2\n"},
        user=staff.id,
        warm=False,
    )
    await settings_files.edit(
        "activity",
        event.id,
        staff.id,
        lambda data: data.update(starter_files=[{"path": "/activity/main.py"}, {"path": "/activity/data/"}]),
    )

    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])
    assert await _files(workspace) == {
        "main.py": "print(1)\n",
        "data": None,
        "data/a.csv": "1\n",
        "data/b.csv": "2\n",
    }

    tree = await _tree(activity)
    await _act(
        test_client, admin, activity,
        op="rename", id=str(tree["main.py"].id), name="start.py", name_version=str(tree["main.py"].name_version),
    )
    await settings_files.edit(
        "activity",
        event.id,
        staff.id,
        lambda data: data.update(starter_files=[{"path": "/activity/start.py"}, {"path": "/activity/data/"}]),
    )
    await _open(test_client, student, event)
    assert "start.py" not in await _files(workspace), "the same entry, given already"


async def test_the_open_carries_the_text_shown_above_each_starter_file(
    test_client: TestClient, test_session: TestSession
):
    """Each starter file's `metadata`, a markdown file in `/activity`, is
    read as it is at each open: above a file, above each file of a folder
    (not above itself), and nothing above a file whose metadata isn't
    there yet."""
    course, event = await _activity(test_session)
    staff, admin = await someone(test_session, (course, "instructor"))
    _, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"main.py": "print(1)\n"})
    activity = await _activity_files(test_session, event)
    await place(
        workspace=activity,
        files={
            "INSTRUCTIONS.md": "# Count to ten\n",
            "data/README.md": "# The data\n",
            "data/a.csv": "1\n",
            "notes.md": "# Notes\n",
        },
        user=staff.id,
        warm=False,
    )
    await settings_files.edit(
        "activity",
        event.id,
        staff.id,
        lambda data: data.update(
            starter_files=[
                {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
                {"path": "/activity/data/", "metadata": "/activity/data/README.md"},
                {"path": "/activity/notes.md", "metadata": "/activity/LATER.md"},
            ]
        ),
    )

    opened_workspace = await _open(test_client, student, event)
    assert sorted(opened_workspace["starter_files"], key=lambda f: f["path"]) == [
        {"path": "data/README.md", "metadata_text": None},
        {"path": "data/a.csv", "metadata_text": "# The data\n"},
        {"path": "main.py", "metadata_text": "# Count to ten\n"},
        {"path": "notes.md", "metadata_text": None},
    ]
    assert "INSTRUCTIONS.md" not in await _files(UUID(opened_workspace["raw_workspace_id"])), "given to nobody"

    await place(workspace=activity, files={"INSTRUCTIONS.md": "# Count to twenty\n"}, user=staff.id, warm=False)
    again = await _open(test_client, student, event)
    assert {f["path"]: f["metadata_text"] for f in again["starter_files"]}["main.py"] == "# Count to twenty\n"


async def test_setting_starter_files_again_keeps_what_is_shown_above_them(
    test_client: TestClient, test_session: TestSession
):
    """The admin route names exactly the files it is given, and one it named
    before keeps its `metadata`."""
    course, event = await _activity(test_session)
    staff, admin = await someone(test_session, (course, "instructor"))
    await _set(test_client, admin, event, {"main.py": "print(1)\n", "old.py": "print(0)\n"})
    await place(
        workspace=await _activity_files(test_session, event),
        files={"INSTRUCTIONS.md": "# Count to ten\n"},
        user=staff.id,
        warm=False,
    )
    await settings_files.edit(
        "activity",
        event.id,
        staff.id,
        lambda data: data.update(
            starter_files=[
                {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
                {"path": "/activity/old.py"},
            ]
        ),
    )

    answer = await _set(test_client, admin, event, {"main.py": "print(1)\n", "extra.py": "print(2)\n"})

    assert "No longer a starter file: /activity/old.py" in answer["actions"]
    event_id = event.id
    test_session.expire_all()
    config = await CourseActivity.Get_Config(test_session, event_id)
    assert config is not None
    assert [entry.model_dump() for entry in config.starter_files] == [
        {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
        {"path": "/activity/extra.py", "metadata": None},
    ]


async def test_the_tutor_is_told_the_path_of_what_is_shown_above_a_starter_file_on_screen(
    test_client: TestClient, test_session: TestSession
):
    """Its path, for `read_file`, not its text; and only in the person's
    work, where the starter file is."""
    course, event = await _activity(test_session)
    staff, admin = await someone(test_session, (course, "instructor"))
    learner, student = await someone(test_session, (course, "student"))
    await _set(test_client, admin, event, {"main.py": "print(1)\n", "notes.md": "# Notes\n"})
    activity = await _activity_files(test_session, event)
    await place(workspace=activity, files={"INSTRUCTIONS.md": "# Count to ten\n"}, user=staff.id, warm=False)
    await settings_files.edit(
        "activity",
        event.id,
        staff.id,
        lambda data: data.update(
            starter_files=[
                {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
                {"path": "/activity/notes.md"},
            ]
        ),
    )
    workspace = UUID((await _open(test_client, student, event))["raw_workspace_id"])
    tree = await _tree(workspace)

    backend = get_backend()
    async with backend.database.session() as session:
        metadata = await starter_files.metadata_in_work(session, workspace)
        assert metadata == {"main.py": "/activity/INSTRUCTIONS.md"}
        assert await starter_files.metadata_in_work(session, activity) == {}
    query = UserQuery(
        message_id=mint(),
        text="where do I start?",
        files_on_screen=[
            ScreenFile(
                entry=tree["main.py"].id, path="main.py", editor=EditorView(kind="code", visible_region="lines 1-1 in view")
            ),
            ScreenFile(entry=tree["notes.md"].id, path="notes.md", editor=EditorView(kind="code")),
        ],
    )
    view = TutorView(
        backend=backend, workspace_id=workspace, user_id=learner.id, workspace_snapshot_id=None, authorize=authorize_workspace_access
    )
    description = await screen.describe_screen(view, query, metadata)
    # No snapshot: the files as they are now, which the tutor is told.
    assert description.splitlines()[-2:] == [
        "- main.py, 1 line (its metadata, shown above it: /activity/INSTRUCTIONS.md) -- lines 1-1 in view",
        "- notes.md, 1 line",
    ]
    assert "as it is now (this question was asked without a snapshot of the files)" in description
    assert "Count to ten" not in description
