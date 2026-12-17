"""An assistant or instructor administers their own course, and no other.

Every route behind a course or course-event admin panel is called three ways
for two courses: by the staff of course A (allowed on A, refused on B), by a
student of A (refused on both), and by a platform admin (allowed on both).
"""

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.course_event import (
    CourseEvent,
    CourseEventRoleAccessBlock,
    CourseEventSlug,
    CourseEventUserAccessBlock,
)
from database.models.file_system import StarterFile, StarterFileMetaData
from database.models.relationships import CoursEventAssociation
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from utils.base58 import encode_uuid
from utils.time import now

from fastapi import status

from typing import Any
from uuid import uuid4

FORBIDDEN = status.HTTP_403_FORBIDDEN


async def tables(session: TestSession):
    await create_tables_for_models(
        session,
        User,
        Course,
        CourseEvent,
        CourseEnrollment,
        CourseEventRoleAccessBlock,
        CourseEventUserAccessBlock,
        CourseEventSlug,
        CoursEventAssociation,
        StarterFile,
        StarterFileMetaData,
    )


async def event_in(session: TestSession, course: Course):
    return await CourseEvent(
        name=f"Event {uuid4().hex[:8]}",
        course_id=course.id,
        description="",
        chat_endpoint="",
        released_at=now(),
    ).create(session)


async def course_with_event(session: TestSession):
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    return course, await event_in(session, course)


async def someone(session: TestSession, course: Course | None, role: CourseRole | None, platform_admin=False):
    user, header = await add_user_and_get_auth_header(
        session, f"person-{uuid4().hex}", platform_admin=platform_admin
    )
    if course is not None and role is not None:
        await CourseEnrollment(user_id=user.id, course_id=course.id, role=role).create(session)
    return user, header


Call = tuple[str, str, dict[str, Any]]


def calls(course: Course, event: CourseEvent, other_event: CourseEvent, user: User) -> dict[str, Call]:
    """Every course-panel route, aimed at `course` and its `event`.

    `other_event` is a second event in the same course: an association needs
    two."""
    e = encode_uuid(event.id)
    return {
        "events for course": ("get", "/admin/for_course", {"params": {"course_id_str": encode_uuid(course.id)}}),
        "create event": (
            "post",
            "/admin/course_event/create",
            {"json": {"course_id": encode_uuid(course.id), "name": f"New {uuid4().hex[:8]}", "description": "", "chat_endpoint": "", "release_local": "2027-01-05T09:00", "time_zone": "America/New_York"}},
        ),
        "associate": ("post", "/admin/course_event/associate", {"json": {"support": encode_uuid(other_event.id), "target": e}}),
        "associations": ("get", "/admin/course_event/associations", {"params": {"course_event_id_str": e}}),
        "description": ("post", "/admin/description", {"json": {"course_event_id": e, "description": "d"}}),
        "config": ("get", "/admin/workspace/config", {"params": {"course_event_id": e}}),
        "set config": ("post", "/admin/workspace/config", {"json": {"course_event_id": e, "config": {}}}),
        "block": ("post", "/admin/course_event/block", {"json": {"course_event_id": e, "type": "user", "value": encode_uuid(user.id), "action": "add"}}),
        "details": ("get", "/admin/course_event/update", {"params": {"course_event_id_str": e}}),
        "update": ("post", "/admin/course_event/update", {"json": {"course_event_id": e, "name": f"Renamed {uuid4().hex[:8]}", "description": "", "peer2peer": False, "release_local": "2027-01-05T09:00", "time_zone": "UTC"}}),
        "set release": ("post", "/admin/course_event/release", {"json": {"course_event_id": e, "release_local": "2027-01-05T09:00", "time_zone": "Europe/Berlin"}}),
        "batch block": ("post", "/admin/course_event/block/batch", {"json": {"course_event_id": e, "emails": [user.email], "action": "add"}}),
        "slug": ("get", "/admin/course_event/slug", {"params": {"course_event_id": e}}),
        "set slug": ("post", "/admin/course_event/slug", {"params": {"course_event_id": e, "slug": f"slug-{uuid4().hex[:8]}"}}),
        "starter files": ("get", "/admin/fs/starter_files", {"params": {"course_event_id": e}}),
        "set starter files": ("post", "/admin/fs/starter_files", {"json": {"course_event_id": e, "starter_files": {}}}),
        "clone": ("post", "/admin/course_event/clone", {"json": {"course_event_id": e, "name": f"Copy {uuid4().hex[:8]}"}}),
    }


async def answers(test_client: TestClient, header, every: dict[str, Call]) -> dict[str, int]:
    out = {}
    for name, (method, path, kwargs) in every.items():
        response = await getattr(test_client, method)(path, headers=header, **kwargs)
        out[name] = response.status_code
    return out


def allowed(codes: dict[str, int]) -> dict[str, bool]:
    return {name: code != FORBIDDEN and code < 400 for name, code in codes.items()}


async def test_staff_administer_their_own_course_and_no_other(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, a_event = await course_with_event(test_session)
    a_other = await event_in(test_session, a)
    b, b_event = await course_with_event(test_session)
    b_other = await event_in(test_session, b)
    target, _ = await someone(test_session, a, "student")

    for role in ("instructor", "assistant"):
        _, header = await someone(test_session, a, role)
        on_a = await answers(test_client, header, calls(a, a_event, a_other, target))
        on_b = await answers(test_client, header, calls(b, b_event, b_other, target))
        assert allowed(on_a) == {name: True for name in on_a}, (role, on_a)
        assert on_b == {name: FORBIDDEN for name in on_b}, (role, on_b)

    _, student = await someone(test_session, a, "student")
    for course, event, other in ((a, a_event, a_other), (b, b_event, b_other)):
        codes = await answers(test_client, student, calls(course, event, other, target))
        assert codes == {name: FORBIDDEN for name in codes}

    _, admin = await someone(test_session, None, None, platform_admin=True)
    for course, event, other in ((a, a_event, a_other), (b, b_event, b_other)):
        codes = await answers(test_client, admin, calls(course, event, other, target))
        assert allowed(codes) == {name: True for name in codes}, codes


async def test_staff_of_several_courses_administer_each_of_them(
    test_client: TestClient, test_session: TestSession
):
    """Instructor in one course, assistant in another, student in a third:
    every course panel works on the first two, and none on the third."""
    await tables(test_session)
    courses = [await course_with_event(test_session) for _ in range(3)]
    others = [await event_in(test_session, course) for course, _ in courses]
    user, header = await someone(test_session, courses[0][0], "instructor")
    await CourseEnrollment(user_id=user.id, course_id=courses[1][0].id, role="assistant").create(test_session)
    await CourseEnrollment(user_id=user.id, course_id=courses[2][0].id, role="student").create(test_session)
    target, _ = await someone(test_session, courses[0][0], "student")

    for (course, event), other in zip(courses[:2], others[:2]):
        codes = await answers(test_client, header, calls(course, event, other, target))
        assert allowed(codes) == {name: True for name in codes}, (course.name, codes)
    (studied, event), other = courses[2], others[2]
    codes = await answers(test_client, header, calls(studied, event, other, target))
    assert codes == {name: FORBIDDEN for name in codes}, codes


async def test_an_association_needs_both_activities_to_be_yours(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, a_event = await course_with_event(test_session)
    _, b_event = await course_with_event(test_session)
    _, header = await someone(test_session, a, "instructor")

    for support, target in ((b_event, a_event), (a_event, b_event)):
        response = await test_client.post(
            "/admin/course_event/associate",
            headers=header,
            json={"support": encode_uuid(support.id), "target": encode_uuid(target.id)},
        )
        assert response.status_code == FORBIDDEN


async def test_a_copy_goes_only_from_a_course_you_staff_to_a_course_you_staff(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, a_event = await course_with_event(test_session)
    b, b_event = await course_with_event(test_session)
    c, _ = await course_with_event(test_session)
    user, header = await someone(test_session, a, "instructor")
    await CourseEnrollment(user_id=user.id, course_id=b.id, role="assistant").create(test_session)

    async def copy(event: CourseEvent, into: Course) -> int:
        response = await test_client.post(
            "/admin/course_event/clone",
            headers=header,
            json={
                "course_event_id": encode_uuid(event.id),
                "name": f"Copy {uuid4().hex[:8]}",
                "course_id": encode_uuid(into.id),
            },
        )
        return response.status_code

    # Between two courses they staff, either way: yes.
    assert (await copy(a_event, b), await copy(b_event, a)) == (200, 200)
    # Into a course they don't staff, or out of one: no.
    _, c_event = await course_with_event(test_session)
    assert (await copy(a_event, c), await copy(c_event, a)) == (FORBIDDEN, FORBIDDEN)


async def test_an_unknown_activity_is_refused_to_staff_and_not_found_by_admins(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, _ = await course_with_event(test_session)
    _, staff = await someone(test_session, a, "instructor")
    _, admin = await someone(test_session, None, None, platform_admin=True)
    nowhere = {"params": {"course_event_id_str": encode_uuid(uuid4())}}

    staff_answer = await test_client.get("/admin/course_event/update", headers=staff, **nowhere)
    admin_answer = await test_client.get("/admin/course_event/update", headers=admin, **nowhere)
    assert (staff_answer.status_code, admin_answer.status_code) == (FORBIDDEN, 404)


async def test_staff_list_only_the_courses_they_staff(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, _ = await course_with_event(test_session)
    b, _ = await course_with_event(test_session)
    c, _ = await course_with_event(test_session)
    user, header = await someone(test_session, a, "instructor")
    await CourseEnrollment(user_id=user.id, course_id=b.id, role="assistant").create(test_session)
    await CourseEnrollment(user_id=user.id, course_id=c.id, role="student").create(test_session)

    def names(response) -> set[str]:
        assert response.status_code == 200
        return {entry["name"] for entry in response.json()["courses"]}

    assert names(await test_client.get("/admin/course/list", headers=header)) == {a.name, b.name}

    _, admin = await someone(test_session, None, None, platform_admin=True)
    assert {a.name, b.name, c.name} <= names(await test_client.get("/admin/course/list", headers=admin))


async def test_a_role_block_names_a_course_role(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, event = await course_with_event(test_session)
    _, header = await someone(test_session, a, "instructor")

    async def block(value: str) -> int:
        response = await test_client.post(
            "/admin/course_event/block",
            headers=header,
            json={"course_event_id": encode_uuid(event.id), "type": "role", "value": value, "action": "add"},
        )
        return response.status_code

    assert await block("assistant") == 200
    assert await block("admin") == 422
