"""A course's and an activity's settings, as files (`routes/settings_files.py`).

Made through the admin routes, as the admin page makes them; changed by
writing the file, as staff do in its editor, or through the routes, which
write it too; read back from the database, which the file is projected into.
"""

import json
from typing import Any, cast
from uuid import UUID

import pytest
from fastapi import HTTPException, status
from sqlmodel import col, select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_activity import ONE_NAME_PER_COURSE, ActivitySlug, CourseActivity, StarterFileSetting
from database.models.file_system import GivenStarterFile
from database.sqlmodel_utils.management import create_tables_for_models
from routes import filesystems, settings_files
from routes.__tests__.roles import course_with_events, someone
from routes.__tests__.roles import tables as role_tables
from routes.tutor_settings import tutor_settings
from database.models.workspace import Workspace
from utils.base58 import decode_uuid, encode_uuid
from wsfs import main as wsfs
from wsfs import models as wsfs_models
from wsfs import place as placing
from wsfs.__tests__.open_files import Browser, World
from wsfs.backend import get_backend
from wsfs.contract import Refusal
from wsfs.watch import WatchedState

PAST = -1


async def _course(session: TestSession):
    await role_tables(session)
    await create_tables_for_models(
        session, ActivitySlug, GivenStarterFile, *wsfs_models.TABLES,
    )
    course, [event] = await course_with_events(session, PAST)
    staff, header = await someone(session, (course, "instructor"))
    return course, event, staff.id, header


async def _made(client: TestClient, header: dict[str, str], course: Course, name: str) -> dict[str, Any]:
    answer = await client.post(
        "/admin/activity/create",
        json={
            "course_id": encode_uuid(course.id),
            "name": name,
            "release_local": "2027-01-05T09:00",
            "time_zone": "America/New_York",
        },
        headers=header,
    )
    assert answer.status_code == status.HTTP_200_OK, answer.text
    return answer.json()


async def _files_of(session: TestSession, activity_id: UUID) -> UUID:
    workspace = await filesystems.find(session, "activity", activity_id=activity_id)
    assert workspace is not None
    return workspace


async def _text(workspace: UUID, path: str = settings_files.SETTINGS) -> str | None:
    backend = get_backend()
    async with backend.database.session() as session:
        node = placing.held_paths(await backend.schema.tree.nodes(session, workspace)).get(placing.segments(path))
        return None if node is None else await placing.text_of(backend.schema, session, node)


async def _settings(workspace: UUID) -> dict[str, Any]:
    return json.loads(await _text(workspace) or "")


async def _write(workspace: UUID, user: UUID, files: dict[str, str]) -> None:
    """Staff writing files, as the editor does; settled once the app has
    acted on them."""
    await wsfs.place(workspace=workspace, files=files, user=user)
    await get_backend().watcher.wait_until_settled()


async def _changed(workspace: UUID, user: UUID, **fields: Any) -> None:
    data = await _settings(workspace)
    data.update(fields)
    await _write(workspace, user, {settings_files.SETTINGS: json.dumps(data, indent=2)})


async def _state(workspace: UUID) -> WatchedState:
    backend = get_backend()
    async with backend.database.session() as session:
        [state] = await backend.watcher.states(session, workspace)
    return state


def _in_effect(state: WatchedState) -> UUID | None:
    """The version in effect, if any."""
    return None if state.in_effect is None else state.in_effect.version


async def _row(session: TestSession, activity_id: UUID) -> CourseActivity:
    session.expire_all()
    row = await session.get(CourseActivity, activity_id)
    assert row is not None
    return row


async def _slug(session: TestSession, activity_id: UUID) -> str | None:
    return (
        await session.exec(select(ActivitySlug.slug).where(col(ActivitySlug.activity_id) == activity_id))
    ).first()


async def test_a_new_activity_has_its_settings_in_its_files(test_client: TestClient, test_session: TestSession):
    course, _, _, header = await _course(test_session)
    created_activity = await _made(test_client, header, course, "Loops")

    workspace = await _files_of(test_session, decode_uuid(created_activity["id"]))
    settings = await _settings(workspace)
    assert settings["name"] == "Loops" and settings["slug"] == created_activity["slug"]
    assert (settings["release"], settings["time_zone"]) == ("2027-01-05T09:00", "America/New_York")
    assert settings["layout"] == "full" and settings["starter_files"] == []
    state = await _state(workspace)
    assert _in_effect(state) == state.current and state.problems == []
    assert state.schema_ is not None and state.schema_["title"] == "Activity settings"
    assert state.title == "Activity settings"


async def test_what_the_file_says_takes_effect(test_client: TestClient, test_session: TestSession):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)

    await _write(workspace, staff, {"main.py": "print(1)\n", "INSTRUCTIONS.md": "# Count to ten\n"})
    await _changed(
        workspace, staff,
        name="Loops, again", slug="loops-again", peer_to_peer=True, release="2027-02-01T10:30",
        starter_files=[{"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"}],
        layout="file_and_chat", layout_file="/activity/main.py",
        tutor={"answers": False, "model": None, "changes": "never"},
    )

    row = await _row(test_session, activity_id)
    assert (row.name, row.peer_to_peer, row.time_zone) == ("Loops, again", True, "America/New_York")
    assert row.released_at.isoformat() == "2027-02-01T15:30:00+00:00"
    assert await _slug(test_session, activity_id) == "loops-again"
    assert row.workspace_config is not None
    assert row.workspace_config.tutor_enabled is False and row.workspace_config.tutor.changes == "never"
    assert row.workspace_config.starter_files == [
        StarterFileSetting(path="/activity/main.py", metadata="/activity/INSTRUCTIONS.md")
    ]
    settings = await tutor_settings(test_session, Workspace(kind="work", name="", activity_id=activity_id))
    assert (settings.layout, settings.layout_file) == ("file_and_chat", "main.py")


async def test_a_setting_changed_while_staff_have_the_file_open_is_not_put_back_by_their_page(
    test_client: TestClient, test_session: TestSession
):
    """The page has heard of the new version, and its document has not got it
    yet: the documents' host has still to merge it. What the page saves then is
    the old settings, with whatever its person typed."""
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)
    world = World(workspace, staff)
    async with world.backend.database.session() as session:
        nodes = placing.held_paths(await world.backend.schema.tree.nodes(session, workspace))
        world.entry = nodes[placing.segments(settings_files.SETTINGS)].id
    _ = await world.backend.registry.acquire_stream(workspace, world.queue)
    try:
        admin = await Browser(world).open()
        assert (await _row(test_session, activity_id)).peer_to_peer is False
        world.host.merges = False

        def turn_on(data: dict[str, Any]) -> None:
            data["peer_to_peer"] = True

        _ = await settings_files.edit("activity", activity_id, staff, turn_on)
        await world.backend.errands.wait_until_done()
        await world.tell()
        assert admin.since == await world.content_version() and '"peer_to_peer": false' in admin.text()
        admin.type("\n")
        admin.sync()
        await admin.save()
        await get_backend().watcher.wait_until_settled()

        assert (await _settings(workspace))["peer_to_peer"] is True
        assert (await _row(test_session, activity_id)).peer_to_peer is True
        [(why, kept)] = await world.beside()
        assert why == Refusal.NOT_SEEN and kept == admin.text(), "the page's text is kept, to the letter"

        # Once the host has merged, the file has the setting and what they typed.
        world.host.merges = True
        await world.rest()
        await get_backend().watcher.wait_until_settled()
        admin.sync()
        assert admin.text() == await world.text() and admin.text().endswith("}\n\n")
        assert (await _settings(workspace))["peer_to_peer"] is True
        assert (await _row(test_session, activity_id)).peer_to_peer is True
    finally:
        await world.backend.registry.release_stream(workspace, world.queue)


async def test_a_version_with_a_problem_changes_nothing_and_says_where(
    test_client: TestClient, test_session: TestSession
):
    """All or nothing: a name another activity in the course has, and a link
    name any activity has, are refused with the rest of the version, and
    the version before stays in effect until one without them."""
    course, _, staff, header = await _course(test_session)
    other = await _made(test_client, header, course, "Recursion")
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)
    in_effect = _in_effect(await _state(workspace))

    await _changed(workspace, staff, name="Recursion", slug=other["slug"], peer_to_peer=True)

    state = await _state(workspace)
    assert _in_effect(state) == in_effect and state.current != in_effect
    assert {(problem.where, problem.blocks) for problem in state.problems} == {("/name", True), ("/slug", True)}
    row = await _row(test_session, activity_id)
    assert (row.name, row.peer_to_peer) == ("Loops", False)

    await _changed(workspace, staff, name="Loops", slug="loops-2", peer_to_peer=True)
    state = await _state(workspace)
    assert _in_effect(state) == state.current and state.problems == []
    assert (await _row(test_session, activity_id)).peer_to_peer is True


async def test_a_name_taken_between_the_check_and_the_write_is_the_same_problem(
    test_client: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    """Another write takes the name after this version's check looked: the
    database refuses the write, and the version is refused with the problem
    the check gives -- in the editor, and from a route that writes the file
    (a 422, not a 500)."""
    course, _, staff, header = await _course(test_session)
    await _made(test_client, header, course, "Recursion")
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)
    in_effect = (await _state(workspace)).in_effect

    async def a_moment_too_soon(*_: object) -> None:
        return None

    monkeypatch.setattr(settings_files, "_namesake", a_moment_too_soon)
    await _changed(workspace, staff, name="Recursion", peer_to_peer=True)

    state = await _state(workspace)
    uniqueness_problem = settings_files.UNIQUENESS_PROBLEMS[ONE_NAME_PER_COURSE]
    assert state.in_effect == in_effect
    assert [(problem.where, problem.what, problem.blocks) for problem in state.problems] == [
        ("/name", "Another activity in this course has this name.", True)
    ] == [(uniqueness_problem.where, uniqueness_problem.what, uniqueness_problem.blocks)]
    row = await _row(test_session, activity_id)
    assert (row.name, row.peer_to_peer) == ("Loops", False)

    with pytest.raises(HTTPException) as refusal:
        await settings_files.edit("activity", activity_id, staff, lambda data: data.update(name="Recursion"))
    assert refusal.value.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY
    # The problems, as `settings_files` raises them: a detail may be any JSON,
    # though Starlette types it a str.
    problems = cast(list[dict[str, Any]], refusal.value.detail)
    assert [problem["where"] for problem in problems] == ["/name"]


async def test_what_the_file_cant_be_is_said_at_its_place(test_client: TestClient, test_session: TestSession):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)

    await _write(workspace, staff, {settings_files.SETTINGS: "{ not json"})
    assert [problem.where for problem in (await _state(workspace)).problems] == [""]

    base = json.dumps({"name": "Loops", "slug": "Not A Slug", "release": "soon", "colour": "blue"})
    await _write(workspace, staff, {settings_files.SETTINGS: base})
    wheres = {problem.where for problem in (await _state(workspace)).problems}
    assert {"/slug", "/colour"} <= wheres


async def test_a_path_not_there_yet_is_a_note_and_the_rest_takes_effect(
    test_client: TestClient, test_session: TestSession
):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)

    await _changed(
        workspace, staff,
        name="Loops 2",
        starter_files=[{"path": "/activity/later.py", "metadata": "/activity/LATER.md"}],
        tutor={"instructions": ["/course/STYLE.md", "/activity/DETAILS.md"]},
    )

    state = await _state(workspace)
    assert _in_effect(state) == state.current
    assert {(problem.where, problem.blocks) for problem in state.problems} == {
        ("/starter_files/0/path", False),
        ("/starter_files/0/metadata", False),
        ("/tutor/instructions/0", False),
        ("/tutor/instructions/1", False),
    }
    assert (await _row(test_session, activity_id)).name == "Loops 2"


@pytest.mark.parametrize(
    ("starter", "shown", "noted"),
    [
        ("/activity/main.py", "/activity/main.py", {"/starter_files/0/path", "/layout_file"}),
        ("/activity/later/", "/activity/later/main.py", {"/starter_files/0/path", "/layout_file"}),
        ("/activity/data/", "/activity/data/main.py", {"/layout_file"}),
    ],
)
async def test_the_file_a_layout_shows_may_not_be_there_yet_either(
    test_client: TestClient, test_session: TestSession, starter: str, shown: str, noted: set[str]
):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)
    await _write(workspace, staff, {"data/a.csv": "1\n"})

    await _changed(
        workspace, staff, name="Loops 2", starter_files=[{"path": starter}], layout="file_and_chat", layout_file=shown
    )

    assert {(problem.where, problem.blocks) for problem in (await _state(workspace)).problems} == {
        (where, False) for where in noted
    }
    assert (await _row(test_session, activity_id)).name == "Loops 2"


async def test_paths_outside_the_course_and_the_activity_and_odd_layouts_are_refused(
    test_client: TestClient, test_session: TestSession
):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)
    await _write(workspace, staff, {"main.py": "print(1)\n", "notes.md": "# Notes\n", "data/a.csv": "1\n"})

    async def wheres(**fields: Any) -> set[str]:
        await _changed(workspace, staff, **fields)
        return {problem.where for problem in (await _state(workspace)).problems if problem.blocks}

    assert await wheres(tutor={"instructions": ["/etc/hosts"]}) == {"/tutor/instructions/0"}
    assert await wheres(tutor={}, starter_files=[{"path": "main.py"}, {"path": "/activity/settings.json"}]) == {
        "/starter_files/0/path",
        "/starter_files/1/path",
    }
    assert await wheres(
        starter_files=[
            {"path": "/activity/main.py", "metadata": "/course/README.md"},
            {"path": "/activity/notes.md", "metadata": "/activity/data/"},
        ]
    ) == {"/starter_files/0/metadata", "/starter_files/1/metadata"}
    assert await wheres(starter_files=["/activity/main.py"]) == {"/starter_files/0"}, "an object, not a path"
    assert await wheres(starter_files=[{"path": "/activity/main.py", "notes": "/activity/notes.md"}]) == {
        "/starter_files/0/notes"
    }
    assert await wheres(starter_files=[{"path": "/activity/main.py"}], layout="file_and_chat", layout_file=None) == {
        "/layout_file"
    }
    assert await wheres(layout="file_and_chat", layout_file="/activity/notes.md") == {"/layout_file"}
    assert await wheres(starter_files=[{"path": "/activity/data/"}], layout_file="/activity/data") == {"/layout_file"}
    assert await wheres(layout_file="/activity/data/a.csv") == set()
    config = (await _row(test_session, activity_id)).workspace_config
    assert config is not None and (config.layout, config.layout_file) == ("file_and_chat", "/activity/data/a.csv")


async def test_the_settings_file_cant_be_deleted_or_renamed(test_client: TestClient, test_session: TestSession):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    workspace = await _files_of(test_session, activity_id)

    refusal = await wsfs.remove(workspace=workspace, path=settings_files.SETTINGS, user=staff)
    assert refusal is not None and "can't be deleted" in refusal
    assert await _text(workspace) is not None


async def test_the_admin_routes_write_the_file(test_client: TestClient, test_session: TestSession):
    course, _, _, header = await _course(test_session)
    created_activity = await _made(test_client, header, course, "Loops")
    workspace = await _files_of(test_session, decode_uuid(created_activity["id"]))

    save_response = await test_client.post(
        "/admin/workspace/config",
        json={"activity_id": created_activity["id"], "config": {"guest_links": True, "tutor": {"changes": "offer"}}},
        headers=header,
    )
    assert save_response.status_code == status.HTTP_200_OK, save_response.text
    settings = await _settings(workspace)
    assert (settings["guest_links"], settings["tutor"]["changes"]) == (True, "offer")

    refusal = await test_client.post(
        "/admin/workspace/config",
        json={"activity_id": created_activity["id"], "config": {"layout": "file_and_chat"}},
        headers=header,
    )
    assert refusal.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY, refusal.text
    assert [problem["where"] for problem in refusal.json()["detail"]] == ["/layout_file"]
    assert (await _settings(workspace))["layout"] == "full", "refused, and not written"


async def test_turning_peer_to_peer_on_holds_from_the_next_request(
    test_client: TestClient, test_session: TestSession
):
    course, _, staff, header = await _course(test_session)
    activity_id = decode_uuid((await _made(test_client, header, course, "Loops"))["id"])
    assert not await CourseActivity.Supports_Peer_to_Peer(test_session, activity_id)

    await _changed(await _files_of(test_session, activity_id), staff, peer_to_peer=True)

    assert await CourseActivity.Supports_Peer_to_Peer(test_session, activity_id)


async def test_a_courses_settings_are_its_file_too(test_client: TestClient, test_session: TestSession):
    course, _, staff, _ = await _course(test_session)
    course_id = course.id

    workspace = await settings_files.ensure("course", course_id, staff)
    assert (await _settings(workspace))["name"] == course.name

    await _write(workspace, staff, {"STYLE.md": "Answer briefly.\n"})
    await _changed(workspace, staff, tutor={"changes": "offer", "instructions": ["/course/STYLE.md"]})
    test_session.expire_all()
    row = await test_session.get(Course, course_id)
    assert row is not None and row.tutor_config is not None
    assert (row.tutor_config.changes, row.tutor_config.instructions) == ("offer", ["/course/STYLE.md"])


async def test_the_preview_says_what_the_tutor_is_told(test_client: TestClient, test_session: TestSession):
    course, _, staff, header = await _course(test_session)
    course_id = course.id
    created_activity = await _made(test_client, header, course, "Loops")
    activity = await _files_of(test_session, decode_uuid(created_activity["id"]))
    course_files = await filesystems.ensure_workspace(test_session, "course", course_id=course_id)
    await _write(course_files, staff, {"TUTOR.md": "Answer in haiku.\n"})
    await _write(activity, staff, {"DETAILS.md": "This week: loops.\n"})

    async def preview(**request: Any) -> dict[str, Any]:
        answer = await test_client.post("/admin/tutor/instructions/preview", json=request, headers=header)
        assert answer.status_code == status.HTTP_200_OK, answer.text
        return answer.json()

    in_effect = await preview(activity_id=created_activity["id"])
    assert [part["path"] for part in in_effect["parts"]] == ["/course/TUTOR.md"]
    assert in_effect["skipped_paths"] == ["/activity/TUTOR.md"]

    await _changed(activity, staff, tutor={"instructions": ["/activity/DETAILS.md", "/course/NOPE.md"]})
    preview_result = await preview(activity_id=created_activity["id"])
    assert [part["path"] for part in preview_result["parts"]] == [None, "/activity/DETAILS.md"]
    assert "This week: loops." in preview_result["parts"][1]["text"]
    assert preview_result["characters"] == sum(len(part["text"]) for part in preview_result["parts"])
    assert preview_result["skipped_paths"] == ["/course/NOPE.md"]

    course_settings = await settings_files.ensure("course", course_id, staff)
    await _changed(course_settings, staff, tutor={"instructions": ["/course/TUTOR.md", "/activity/DETAILS.md"]})
    across = await preview(course_id=encode_uuid(course_id))
    assert [part["path"] for part in across["parts"]] == ["/course/TUTOR.md"]


async def test_old_settings_get_their_first_file_from_the_database(test_session: TestSession):
    """An activity made before settings were files has its file written
    from its row, when anybody first sets something."""
    _, event, staff, _ = await _course(test_session)
    event_id, staff_id = event.id, staff

    workspace = await settings_files.ensure("activity", event_id, staff_id)

    settings = await _settings(workspace)
    assert settings["name"] == event.name and settings["slug"] == f"activity-{str(event_id)[:8]}"
    assert (await _state(workspace)).problems == []
    assert await _slug(test_session, event_id) == settings["slug"]


async def test_at_start_every_course_and_activity_gets_its_settings_file(test_session: TestSession):
    """Made before settings were files: written from their rows at start."""
    course, event, _, _ = await _course(test_session)
    course_id, course_name, event_id, event_name = course.id, course.name, event.id, event.name
    # The course's files made already, and looked at: a row that says
    # there is no settings file is not a settings file.
    await get_backend().watcher.check(await filesystems.ensure_workspace(test_session, "course", course_id=course_id))

    await settings_files.write_first_settings_files()

    course_files = await filesystems.find(test_session, "course", course_id=course_id)
    assert course_files is not None
    assert (await _settings(course_files))["name"] == course_name
    activity_files = await _files_of(test_session, event_id)
    assert (await _settings(activity_files))["name"] == event_name

    # A second start writes nothing more.
    before = await _state(activity_files)
    await settings_files.write_first_settings_files()
    assert (await _state(activity_files)).current == before.current
