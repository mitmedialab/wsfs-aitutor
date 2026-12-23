"""Copying an activity: what the copy takes with it, where it may go, and
what is refused."""

import hashlib
import json

from conftest import TestSession, TestClient, TestAdmin, TestAdminHeader, TestCourse
from database.models.course import Course
from database.models.course_activity import (
    CourseActivity,
    ActivityRoleAccessBlock,
    ActivitySlug,
    StarterFileSetting,
    WorkspaceConfig,
)
from database.models.file_system import GivenStarterFile
from database.models.workspace import Workspace
from database.models.relationships import ActivityAssociation
from database.sqlmodel_utils.management import create_tables_for_models
from routes import filesystems, settings_files
from routes.__tests__.roles import someone
from routes.__tests__.roles import tables as role_tables
from routes.admin import activity as admin_activity
from routes.admin.activity import CloneActivity
from utils.base58 import encode_uuid, decode_uuid
from wsfs import models as wsfs
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.main import place

import pytest
from sqlmodel import select

from datetime import datetime, timezone
import uuid


def unique_name(prefix: str) -> str:
    return f"{prefix} {uuid.uuid4().hex[:10]}"


async def tables(session: TestSession):
    await create_tables_for_models(
        session,
        Course,
        CourseActivity,
        ActivitySlug,
        ActivityRoleAccessBlock,
        ActivityAssociation,
        GivenStarterFile,
        Workspace,
        *wsfs.TABLES,
    )


async def source_event(session: TestSession, course: Course, author: uuid.UUID | None = None) -> CourseActivity:
    """An activity with everything a clone could carry: settings, a slug,
    an access block, an association and, written by `author`, starter
    files in its own files (one with a file shown above it)."""
    event = await CourseActivity(
        name=unique_name("Week 3"),
        course_id=course.id,
        peer_to_peer=True,
        workspace_config=WorkspaceConfig(tutor_enabled=False),
    ).create(session)
    await ActivitySlug(
        activity_id=event.id, slug=f"source-{uuid.uuid4().hex[:10]}"
    ).create(session)
    if author is not None:
        files = await settings_files.ensure("activity", event.id, author)
        await place(
            workspace=files,
            files={"main.py": 'print("hello")\n', "notes/readme.md": "# Week 3\n", "INSTRUCTIONS.md": "# Say hello\n"},
            user=author,
            warm=False,
        )
        await settings_files.edit(
            "activity",
            event.id,
            author,
            lambda data: data.update(
                starter_files=[
                    {"path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md"},
                    {"path": "/activity/notes/readme.md"},
                ]
            ),
        )
        await session.refresh(event)
    await ActivityRoleAccessBlock(activity_id=event.id, role="student").create(
        session
    )
    supporting_activity = await CourseActivity(
        name=unique_name("Week 2"), course_id=course.id
    ).create(session)
    await ActivityAssociation(
        activity_id=event.id, supporting_activity_id=supporting_activity.id
    ).create(session)
    return event


async def clone(
    client: TestClient, header: TestAdminHeader, request: CloneActivity.Request
):
    return await client.post(
        "/admin/activity/clone", headers=[header], json=request.model_dump()
    )


async def files_of(session: TestSession, activity_id: str) -> dict[str, str | None]:
    """Every live path in the activity's own files, with its text; None
    for a folder."""
    workspace = await filesystems.find(session, "activity", activity_id=decode_uuid(activity_id))
    assert workspace is not None
    backend = get_backend()
    files: dict[str, str | None] = {}
    async with backend.database.session() as read_session:
        nodes = await backend.schema.tree.nodes(read_session, workspace)
        for path, node in placing.held_paths(nodes).items():
            files[placing.join_path(path)] = (
                None if node.is_folder else await placing.text_of(backend.schema, read_session, node)
            )
    return files


def starter_files(files: dict[str, str | None]) -> dict[str, str | None]:
    return {path: text for path, text in files.items() if path != "settings.json"}


async def test_clone_copies_settings_and_starter_files(
    test_session: TestSession,
    test_client: TestClient,
    test_admin: TestAdmin,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course, test_admin.id)
    source_id = encode_uuid(source.id)
    name = unique_name("Week 3, again")

    response = await clone(
        test_client,
        test_admin_header,
        CloneActivity.Request(
            activity_id=source_id, name=name, release_local="2027-01-11T09:00", time_zone="UTC"
        ),
    )
    assert response.status_code == 200, response.text
    data = CloneActivity.Response(**response.json())
    assert data.starter_files == 2
    assert data.id != source_id

    copy = (
        await test_session.exec(
            select(CourseActivity).where(CourseActivity.id == decode_uuid(data.id))
        )
    ).one()
    assert copy.name == name
    assert copy.course_id == test_course.id
    assert copy.peer_to_peer is True
    assert copy.workspace_config is not None
    assert copy.workspace_config.starter_files == [
        StarterFileSetting(path="/activity/main.py", metadata="/activity/INSTRUCTIONS.md"),
        StarterFileSetting(path="/activity/notes/readme.md"),
    ]
    assert copy.workspace_config.model_copy(update={"starter_files": []}) == WorkspaceConfig(tutor_enabled=False)
    assert copy.released_at == datetime(2027, 1, 11, 9, tzinfo=timezone.utc)

    expected_files = {
        "main.py": 'print("hello")\n',
        "notes": None,
        "notes/readme.md": "# Week 3\n",
        "INSTRUCTIONS.md": "# Say hello\n",
    }
    copied_files = await files_of(test_session, data.id)
    assert starter_files(copied_files) == expected_files
    assert starter_files(await files_of(test_session, source_id)) == expected_files
    settings = json.loads(copied_files["settings.json"] or "")
    assert (settings["name"], settings["slug"], settings["release"]) == (name, data.slug, "2027-01-11T09:00")
    assert settings["tutor"]["answers"] is False

    slug = (
        await test_session.exec(
            select(ActivitySlug.slug).where(
                ActivitySlug.activity_id == copy.id
            )
        )
    ).one()
    assert slug == data.slug
    assert slug.startswith("week-3-again-")

    blocks = (
        await test_session.exec(
            select(ActivityRoleAccessBlock).where(
                ActivityRoleAccessBlock.activity_id == copy.id
            )
        )
    ).all()
    assert blocks == []
    associations = await ActivityAssociation.Get_Associations(test_session, copy.id)
    assert associations == []


async def test_clone_into_another_course(
    test_session: TestSession,
    test_client: TestClient,
    test_admin: TestAdmin,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course, test_admin.id)
    other = await Course(name=unique_name("Next term"), description="").create(
        test_session
    )

    response = await clone(
        test_client,
        test_admin_header,
        CloneActivity.Request(
            activity_id=encode_uuid(source.id),
            name=source.name,
            course_id=encode_uuid(other.id),
        ),
    )
    assert response.status_code == 200, response.text
    data = CloneActivity.Response(**response.json())

    copy = (
        await test_session.exec(
            select(CourseActivity).where(CourseActivity.id == decode_uuid(data.id))
        )
    ).one()
    assert copy.course_id == other.id
    assert copy.name == source.name
    assert set(starter_files(await files_of(test_session, data.id))) == {
        "main.py",
        "notes",
        "notes/readme.md",
        "INSTRUCTIONS.md",
    }


async def test_clone_refuses_what_it_cannot_do(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course)
    source_id = encode_uuid(source.id)
    nobody = encode_uuid(uuid.uuid4())

    async def status(**fields) -> int:
        request = CloneActivity.Request(
            **{"activity_id": source_id, "name": unique_name("Copy"), **fields}
        )
        return (await clone(test_client, test_admin_header, request)).status_code

    assert await status(activity_id=nobody) == 404
    assert await status(course_id=nobody) == 404
    assert await status(name=source.name) == 409
    assert await status(name="   ") == 422

    count = (
        await test_session.exec(
            select(CourseActivity).where(CourseActivity.course_id == test_course.id)
        )
    ).all()
    assert len(count) == 2  # the source and its supporting event, nothing more


async def test_a_copy_that_loses_its_name_a_moment_before_is_refused_as_its_look_would(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
    monkeypatch: pytest.MonkeyPatch,
):
    """Another write takes the copy's name between the look and the insert:
    the database refuses the insert, and the answer is the look's 409, with
    nothing made -- not a 500."""
    await tables(test_session)
    source = await source_event(test_session, test_course)
    taken_name = source.name

    async def a_moment_too_soon(*_):
        return None

    monkeypatch.setattr(admin_activity, "namesake", a_moment_too_soon)
    refusal = await clone(
        test_client,
        test_admin_header,
        CloneActivity.Request(activity_id=encode_uuid(source.id), name=taken_name),
    )
    assert (refusal.status_code, refusal.json()["detail"]) == (409, admin_activity.NAME_TAKEN)
    count = (
        await test_session.exec(
            select(CourseActivity).where(CourseActivity.course_id == test_course.id)
        )
    ).all()
    assert len(count) == 2  # the source and its supporting event, nothing more


async def test_clone_needs_an_admin(
    test_session: TestSession,
    test_client: TestClient,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course)
    response = await test_client.post(
        "/admin/activity/clone",
        json=CloneActivity.Request(
            activity_id=encode_uuid(source.id), name=unique_name("Copy")
        ).model_dump(),
    )
    assert response.status_code in (401, 403)


async def test_the_pictures_in_a_copys_files_are_seen_in_it_and_in_the_work_it_starts(
    test_session: TestSession,
    test_client: TestClient,
    test_admin: TestAdmin,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    """In a copy of a copy too. A picture no file names is left behind."""
    await role_tables(test_session)
    await tables(test_session)
    _, student = await someone(test_session, (test_course, "student"))
    source = await source_event(test_session, test_course, test_admin.id)
    files = await filesystems.find(test_session, "activity", activity_id=source.id)
    assert files is not None
    picture, unused = (f"{name} {uuid.uuid4()}".encode() for name in ("picture", "unused"))
    digests = {data: hashlib.sha256(data).hexdigest() for data in (picture, unused)}
    for data, digest in digests.items():
        answer = await test_client.put(
            f"/wsfs/workspaces/{files}/assets/{digest}?purpose=board", headers=[test_admin_header], content=data
        )
        assert answer.status_code == 200, answer.text
    await place(
        workspace=files,
        files={"main.py": f"# asset:wsfs-{digests[picture]}\n"},
        user=test_admin.id,
        warm=False,
    )

    activity_id = encode_uuid(source.id)
    for _ in range(2):
        response = await clone(
            test_client, test_admin_header, CloneActivity.Request(activity_id=activity_id, name=unique_name("Copy"))
        )
        assert response.status_code == 200, response.text
        activity_id = response.json()["id"]
        copy_files = await filesystems.find(test_session, "activity", activity_id=decode_uuid(activity_id))
        opened = await test_client.get(
            "/workspace/default", params={"slug_or_activity_id": activity_id}, headers=student
        )
        assert opened.status_code == 200, opened.text
        for workspace in (copy_files, opened.json()["raw_workspace_id"]):
            at = f"/wsfs/workspaces/{workspace}/blobs"
            seen = await test_client.get(f"{at}/{digests[picture]}", headers=student)
            assert (seen.status_code, seen.content) == (200, picture)
            assert (await test_client.get(f"{at}/{digests[unused]}", headers=student)).status_code == 404
