"""Starter files: the server gives each workspace its activity's, once each,
and the page shows the markdown file their settings name above each.

Set through the admin route, which writes them into the activity's own files
(`/activity`) and names them in its settings, as the settings file does;
opened through `/workspace/default`, as the page does, and read back from
the workspace's own tree. The rule is in `routes/workspace/starter_files.py`.
"""

import asyncio
import logging
from uuid import UUID

import pytest
from fastapi import status
from sqlmodel import col, select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_activity import CourseActivity, ActivitySlug
from database.models.file_system import GivenStarterFile
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.roles import course_with_events, someone
from routes.__tests__.roles import tables as role_tables
from routes import filesystems
from routes.workspace import starter_files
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
