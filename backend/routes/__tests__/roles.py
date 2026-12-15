"""What a user's role decides today, pinned before roles are reworked.

A user has one role for the whole platform (`users.role`): student, admin,
instructor or assistant. It decides four things, each tested here:

- the admin routes answer only `admin`;
- a student sees a course event as unavailable until its date, everybody
  else sees it as available;
- a block on a role hides a course event from that role's list;
- a student can't join another student's shared workspace unless the
  activity is peer-to-peer, and anybody who isn't a student can.
"""

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import (
    CourseEvent,
    CourseEventRoleAccessBlock,
    CourseEventUserAccessBlock,
)
from database.models.user import User, RoleType
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from routes.course_event import GetAllCourseEvents
from utils.base58 import encode_uuid
from utils.time import now

from fastapi import status

from datetime import timedelta
from uuid import uuid4

ROLES: list[RoleType] = ["student", "admin", "instructor", "assistant"]


async def tables(session: TestSession):
    await create_tables_for_models(
        session,
        User,
        Course,
        CourseEvent,
        CourseEnrollment,
        CourseEventRoleAccessBlock,
        CourseEventUserAccessBlock,
        Workspace,
        WorkspaceSubscription,
    )


async def person(session: TestSession, role: RoleType):
    return await add_user_and_get_auth_header(session, f"{role}-{uuid4().hex}", role)


async def course_with_events(session: TestSession, *days_from_now: int, peer_to_peer=False):
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    events = [
        await CourseEvent(
            name=f"Event {uuid4().hex[:8]}",
            course_id=course.id,
            description="",
            chat_endpoint="",
            peer_to_peer=peer_to_peer,
            timestamp=now() + timedelta(days=days),
        ).create(session)
        for days in days_from_now
    ]
    return course, events


async def test_only_the_admin_role_passes_the_admin_check(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    for role in ROLES:
        _, header = await person(test_session, role)
        check = await test_client.get("/admin/check", headers=header)
        listing = await test_client.get("/admin/course/list", headers=header)
        expected = status.HTTP_200_OK if role == "admin" else status.HTTP_403_FORBIDDEN
        assert (role, check.status_code) == (role, expected)
        assert (role, listing.status_code) == (role, expected)


async def test_only_students_wait_for_an_events_date(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, (past, future) = await course_with_events(test_session, -1, 7)

    for role in ROLES:
        user, header = await person(test_session, role)
        await CourseEnrollment(user_id=user.id, course_id=course.id).create(test_session)

        response = await test_client.get("/course-event/all", headers=header)
        assert response.status_code == status.HTTP_200_OK
        entries = GetAllCourseEvents.Response(**response.json()).course_events_by_course[
            course.name
        ]
        available = {entry.id: entry.available for entry in entries}
        assert available[encode_uuid(past.id)] is True
        assert (role, available[encode_uuid(future.id)]) == (role, role != "student")


async def test_a_block_on_a_role_hides_the_event_from_that_role_only(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, (open_event, blocked) = await course_with_events(test_session, -1, -1)
    await CourseEventRoleAccessBlock(course_event_id=blocked.id, role="student").create(
        test_session
    )

    for role in ROLES:
        user, header = await person(test_session, role)
        await CourseEnrollment(user_id=user.id, course_id=course.id).create(test_session)

        response = await test_client.get("/course-event/all", headers=header)
        ids = {
            entry.id
            for entry in GetAllCourseEvents.Response(**response.json()).course_events_by_course[
                course.name
            ]
        }
        assert encode_uuid(open_event.id) in ids
        assert (role, encode_uuid(blocked.id) in ids) == (role, role != "student")


async def test_who_may_join_a_shared_workspace(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    _, (solo,) = await course_with_events(test_session, -1)
    _, (pairs,) = await course_with_events(test_session, -1, peer_to_peer=True)

    async def workspace_of(role: RoleType, event: CourseEvent, shared=True):
        owner, _ = await person(test_session, role)
        workspace = await Workspace(
            name="w", user_id=owner.id, course_event_id=event.id
        ).create(test_session)
        if shared:
            await workspace.share(test_session)
        return workspace

    async def join(role: RoleType, workspace: Workspace) -> int:
        _, header = await person(test_session, role)
        response = await test_client.post(
            "/workspace/subscribe",
            headers=header,
            json={"workspace_id": encode_uuid(workspace.id)},
        )
        return response.status_code

    ok, refused = status.HTTP_200_OK, status.HTTP_400_BAD_REQUEST

    # a student's shared workspace in an activity that isn't peer-to-peer
    students_solo = await workspace_of("student", solo)
    assert {role: await join(role, students_solo) for role in ROLES} == {
        "student": refused,
        "admin": ok,
        "instructor": ok,
        "assistant": ok,
    }

    # in a peer-to-peer activity, students may join one another
    students_pairs = await workspace_of("student", pairs)
    assert {role: await join(role, students_pairs) for role in ROLES} == {
        role: ok for role in ROLES
    }

    # an instructor's shared workspace: any student may join, peer-to-peer or not
    instructors_solo = await workspace_of("instructor", solo)
    assert await join("student", instructors_solo) == ok

    # nobody joins a workspace that isn't shared
    private = await workspace_of("student", pairs, shared=False)
    assert {role: await join(role, private) for role in ROLES} == {
        role: refused for role in ROLES
    }
