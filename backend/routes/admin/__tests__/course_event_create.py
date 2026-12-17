"""Making an activity: its slug comes from its name, numbered when taken,
and making it twice answers the first."""

from conftest import TestSession, TestClient, TestAdminHeader, TestCourse
from database.models.course import Course
from database.models.course_event import CourseEvent, CourseEventSlug
from database.sqlmodel_utils.management import create_tables_for_models
from routes.admin.course_event import CreateCourseEvent
from utils.base58 import encode_uuid

from sqlmodel import select

import uuid


def unique_name(prefix: str) -> str:
    return f"{prefix} {uuid.uuid4().hex[:10]}"


async def tables(session: TestSession):
    await create_tables_for_models(session, Course, CourseEvent, CourseEventSlug)


async def create(
    client: TestClient,
    header: TestAdminHeader,
    course: Course,
    name: str,
    error_on_duplicate: bool = False,
):
    request = CreateCourseEvent.Request(
        course_id=encode_uuid(course.id),
        name=name,
        description="A description",
        chat_endpoint="",
        release_local="2026-01-05T09:00",
        time_zone="UTC",
        error_on_duplicate=error_on_duplicate,
    )
    return await client.post(
        "/admin/course_event/create", headers=[header], json=request.model_dump()
    )


async def test_create_slugifies_the_name(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    name = unique_name("Week One: Loops & Lists")
    response = await create(test_client, test_admin_header, test_course, name)
    assert response.status_code == 200
    data = CreateCourseEvent.Response(**response.json())
    assert data.slug == "week-one-loops-lists-" + name.split(" ")[-1]


async def test_create_numbers_a_slug_that_is_taken(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    other = await Course(name=unique_name("Other course"), description="").create(
        test_session
    )
    name = unique_name("Shared Name")

    first = CreateCourseEvent.Response(
        **(await create(test_client, test_admin_header, test_course, name)).json()
    )
    second = CreateCourseEvent.Response(
        **(await create(test_client, test_admin_header, other, name)).json()
    )

    assert first.slug is not None
    assert second.slug == f"{first.slug}-1"
    assert first.id != second.id


async def test_create_twice_in_one_course_returns_the_first(
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
):
    await tables(test_session)
    name = unique_name("Twice")
    first = CreateCourseEvent.Response(
        **(await create(test_client, test_admin_header, test_course, name)).json()
    )
    again = await create(test_client, test_admin_header, test_course, name)
    assert again.status_code == 200
    assert CreateCourseEvent.Response(**again.json()) == first

    refusal = await create(
        test_client, test_admin_header, test_course, name, error_on_duplicate=True
    )
    assert refusal.status_code == 409

    events = (
        await test_session.exec(
            select(CourseEvent).where(
                CourseEvent.course_id == test_course.id, CourseEvent.name == name
            )
        )
    ).all()
    assert len(events) == 1

    slugs = (
        await test_session.exec(
            select(CourseEventSlug).where(
                CourseEventSlug.course_event_id == events[0].id
            )
        )
    ).all()
    assert [slug.slug for slug in slugs] == [first.slug]
