"""Making an activity: its slug comes from its name, numbered when taken,
and making it twice answers the first. Its name is unique in its course,
which the database holds every row to, exactly as written; a create that
loses its name to another write a moment before answers as its own look
would have."""

from conftest import TestSession, TestClient, TestAdminHeader, TestCourse
from database.models.course import Course
from database.models.course_activity import ONE_NAME_PER_COURSE, CourseActivity, ActivitySlug
from database.models.file_system import GivenStarterFile, StarterFile, StarterFileMetaData, StarterFilePlacement
from database.models.workspace import Workspace
from database.sqlmodel_utils.locks import violated
from database.sqlmodel_utils.management import create_tables_for_models
from routes.admin import activity as admin_activity
from routes.admin.activity import CreateActivity
from utils.base58 import encode_uuid
from wsfs import models as wsfs

import pytest
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select

import uuid


def unique_name(prefix: str) -> str:
    return f"{prefix} {uuid.uuid4().hex[:10]}"


async def tables(session: TestSession):
    """What making an activity writes: its row, its slug, and its files,
    which hold its settings."""
    await create_tables_for_models(
        session,
        Course,
        CourseActivity,
        ActivitySlug,
        StarterFile,
        StarterFileMetaData,
        StarterFilePlacement,
        GivenStarterFile,
        Workspace,
        *wsfs.TABLES,
    )


async def create(
    client: TestClient,
    header: TestAdminHeader,
    course: Course,
    name: str,
    error_on_duplicate: bool = False,
):
    request = CreateActivity.Request(
        course_id=encode_uuid(course.id),
        name=name,
        chat_endpoint="",
        release_local="2026-01-05T09:00",
        time_zone="UTC",
        error_on_duplicate=error_on_duplicate,
    )
    return await client.post(
        "/admin/activity/create", headers=[header], json=request.model_dump()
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
    data = CreateActivity.Response(**response.json())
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

    first = CreateActivity.Response(
        **(await create(test_client, test_admin_header, test_course, name)).json()
    )
    second = CreateActivity.Response(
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
    first = CreateActivity.Response(
        **(await create(test_client, test_admin_header, test_course, name)).json()
    )
    again = await create(test_client, test_admin_header, test_course, name)
    assert again.status_code == 200
    assert CreateActivity.Response(**again.json()) == first

    refusal = await create(
        test_client, test_admin_header, test_course, name, error_on_duplicate=True
    )
    assert refusal.status_code == 409

    events = (
        await test_session.exec(
            select(CourseActivity).where(
                CourseActivity.course_id == test_course.id, CourseActivity.name == name
            )
        )
    ).all()
    assert len(events) == 1

    slugs = (
        await test_session.exec(
            select(ActivitySlug).where(
                ActivitySlug.activity_id == events[0].id
            )
        )
    ).all()
    assert [slug.slug for slug in slugs] == [first.slug]


async def test_the_database_holds_a_course_to_one_activity_of_a_name(
    test_session: TestSession,
    test_course: TestCourse,
):
    await tables(test_session)
    other = await Course(name=unique_name("Other course"), description="").create(test_session)
    name = unique_name("Loops")
    course_id, other_id = test_course.id, other.id
    await CourseActivity(name=name, course_id=course_id, chat_endpoint="").create(test_session)

    async def refused(course: uuid.UUID, named: str) -> str | None:
        """The rule a second row breaks; None for none."""
        try:
            test_session.add(CourseActivity(name=named, course_id=course, chat_endpoint=""))
            await test_session.commit()
            return None
        except IntegrityError as error:
            await test_session.rollback()
            return violated(error)

    assert {
        "the same name in the course": await refused(course_id, name),
        "the same name in another course": await refused(other_id, name),
        "the name in other letters' case": await refused(course_id, name.upper()),
        "the name with a space after it": await refused(course_id, f"{name} "),
    } == {
        "the same name in the course": ONE_NAME_PER_COURSE,
        "the same name in another course": None,
        "the name in other letters' case": None,
        "the name with a space after it": None,
    }, "compared exactly as written, as the routes and the settings file compare names"


@pytest.mark.parametrize("error_on_duplicate", [False, True])
async def test_a_create_that_loses_its_name_a_moment_before_answers_as_its_look_would(
    error_on_duplicate: bool,
    test_session: TestSession,
    test_client: TestClient,
    test_admin_header: TestAdminHeader,
    test_course: TestCourse,
    monkeypatch: pytest.MonkeyPatch,
):
    """Another write (a settings file renaming another activity, which takes
    no lock on the name) takes the name between this create's look and its
    insert: the database refuses the insert, and the answer is the one its
    look would have given had it found the other -- never a 500."""
    await tables(test_session)
    name = unique_name("Raced")
    first = CreateActivity.Response(
        **(await create(test_client, test_admin_header, test_course, name)).json()
    )
    looks = []
    found = admin_activity.namesake

    async def a_moment_too_soon(*args):
        looks.append(args[2])
        return None if len(looks) == 1 else await found(*args)

    monkeypatch.setattr(admin_activity, "namesake", a_moment_too_soon)

    raced = await create(
        test_client, test_admin_header, test_course, name, error_on_duplicate=error_on_duplicate
    )
    assert looks == [name, name], "looked, missed, lost the insert, looked again"
    if error_on_duplicate:
        assert (raced.status_code, raced.json()["detail"]) == (409, "Activity already exists")
    else:
        assert raced.status_code == 200, raced.text
        assert CreateActivity.Response(**raced.json()) == first
    named = (
        await test_session.exec(
            select(CourseActivity.id)
            .where(col(CourseActivity.course_id) == test_course.id)
            .where(col(CourseActivity.name) == name)
        )
    ).all()
    assert len(named) == 1
