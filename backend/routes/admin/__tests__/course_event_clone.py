"""Copying an activity: what the copy takes with it, where it may go, and
what is refused."""

from conftest import TestSession, TestClient, TestAdminHeader, TestCourse
from database.models.course import Course
from database.models.course_event import (
    CourseEvent,
    CourseEventRoleAccessBlock,
    CourseEventSlug,
    WorkspaceConfig,
)
from database.models.file_system import StarterFile, StarterFileMetaData
from database.models.relationships import CoursEventAssociation
from database.sqlmodel_utils.management import create_tables_for_models
from routes.admin.course_event import CloneCourseEvent
from routes.admin.file_system import get_existing
from utils.base58 import encode_uuid, decode_uuid

from sqlmodel import select

from datetime import datetime, timezone
import uuid


def unique_name(prefix: str) -> str:
    return f"{prefix} {uuid.uuid4().hex[:10]}"


async def tables(session: TestSession):
    await create_tables_for_models(
        session,
        Course,
        CourseEvent,
        CourseEventSlug,
        CourseEventRoleAccessBlock,
        CoursEventAssociation,
        StarterFile,
        StarterFileMetaData,
    )


async def source_event(session: TestSession, course: Course) -> CourseEvent:
    """An activity with everything a clone could carry: settings, starter
    files (one with metadata), a slug, an access block and an association."""
    event = await CourseEvent(
        name=unique_name("Week 3"),
        course_id=course.id,
        description="Loops, and a quiz at the end.",
        chat_endpoint="tutor",
        peer_to_peer=True,
        workspace_config=WorkspaceConfig(tutor_enabled=False),
    ).create(session)
    await CourseEventSlug(
        course_event_id=event.id, slug=f"source-{uuid.uuid4().hex[:10]}"
    ).create(session)
    main = await StarterFile(
        course_event_id=event.id, path="main.py", content='print("hello")\n'
    ).create(session)
    await StarterFileMetaData(starter_file_id=main.id, content='{"pinned": true}').create(
        session
    )
    await StarterFile(
        course_event_id=event.id, path="notes/readme.md", content="# Week 3\n"
    ).create(session)
    await CourseEventRoleAccessBlock(course_event_id=event.id, role="student").create(
        session
    )
    supporting = await CourseEvent(
        name=unique_name("Week 2"), course_id=course.id, description="", chat_endpoint=""
    ).create(session)
    await CoursEventAssociation(
        course_event_id=event.id, supporting_course_event_id=supporting.id
    ).create(session)
    return event


async def clone(
    client: TestClient, header: TestAdminHeader, request: CloneCourseEvent.Request
):
    return await client.post(
        "/admin/course_event/clone", headers=[header], json=request.model_dump()
    )


async def starter_files(session: TestSession, course_event_id: str):
    return {
        file.path: (file.content, metadata.content if metadata else None)
        for file, metadata in await get_existing(course_event_id, session)
    }


async def test_clone_copies_settings_and_starter_files(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course)
    source_id = encode_uuid(source.id)
    name = unique_name("Week 3, again")

    response = await clone(
        test_client,
        test_admin_header,
        CloneCourseEvent.Request(
            course_event_id=source_id, name=name, release_local="2027-01-11T09:00", time_zone="UTC"
        ),
    )
    assert response.status_code == 200, response.text
    data = CloneCourseEvent.Response(**response.json())
    assert data.starter_files == 2
    assert data.id != source_id

    copy = (
        await test_session.exec(
            select(CourseEvent).where(CourseEvent.id == decode_uuid(data.id))
        )
    ).one()
    assert copy.name == name
    assert copy.course_id == test_course.id
    assert copy.description == "Loops, and a quiz at the end."
    assert copy.chat_endpoint == "tutor"
    assert copy.peer_to_peer is True
    assert copy.workspace_config == WorkspaceConfig(tutor_enabled=False)
    assert copy.released_at == datetime(2027, 1, 11, 9, tzinfo=timezone.utc)

    expected = {
        "main.py": ('print("hello")\n', '{"pinned": true}'),
        "notes/readme.md": ("# Week 3\n", None),
    }
    assert await starter_files(test_session, data.id) == expected
    assert await starter_files(test_session, source_id) == expected

    slug = (
        await test_session.exec(
            select(CourseEventSlug.slug).where(
                CourseEventSlug.course_event_id == copy.id
            )
        )
    ).one()
    assert slug == data.slug
    assert slug.startswith("week-3-again-")

    blocks = (
        await test_session.exec(
            select(CourseEventRoleAccessBlock).where(
                CourseEventRoleAccessBlock.course_event_id == copy.id
            )
        )
    ).all()
    assert blocks == []
    associations = await CoursEventAssociation.Get_Associations(test_session, copy.id)
    assert associations == []


async def test_clone_into_another_course(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    source = await source_event(test_session, test_course)
    other = await Course(name=unique_name("Next term"), description="").create(
        test_session
    )

    response = await clone(
        test_client,
        test_admin_header,
        CloneCourseEvent.Request(
            course_event_id=encode_uuid(source.id),
            name=source.name,
            course_id=encode_uuid(other.id),
        ),
    )
    assert response.status_code == 200, response.text
    data = CloneCourseEvent.Response(**response.json())

    copy = (
        await test_session.exec(
            select(CourseEvent).where(CourseEvent.id == decode_uuid(data.id))
        )
    ).one()
    assert copy.course_id == other.id
    assert copy.name == source.name
    assert len(await starter_files(test_session, data.id)) == 2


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
        request = CloneCourseEvent.Request(
            **{"course_event_id": source_id, "name": unique_name("Copy"), **fields}
        )
        return (await clone(test_client, test_admin_header, request)).status_code

    assert await status(course_event_id=nobody) == 404
    assert await status(course_id=nobody) == 404
    assert await status(name=source.name) == 409
    assert await status(name="   ") == 422

    count = (
        await test_session.exec(
            select(CourseEvent).where(CourseEvent.course_id == test_course.id)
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
        "/admin/course_event/clone",
        json=CloneCourseEvent.Request(
            course_event_id=encode_uuid(source.id), name=unique_name("Copy")
        ).model_dump(),
    )
    assert response.status_code in (401, 403)
