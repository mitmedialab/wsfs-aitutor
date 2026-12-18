"""What a role decides: a platform admin everywhere, a course role in its course.

A user is a platform admin or not (`users.platform_admin`); `student`,
`assistant` and `instructor` are on an enrollment and hold in that course only
(`routes/roles.py`). Each rule is tested here:

- the activities list (`/course-event/all`) shows each enrolled course apart,
  with the asker's role in it;
- the admin page answers platform admins and anybody who staffs a course;
  making courses and users, enrolling, and the encode/decode routes answer
  platform admins only;
- a student waits for an activity's release; a platform admin, or the
  course's assistant or instructor, doesn't -- and staffing one course makes
  nobody more than a student in another;
- a block on a role hides an activity from people with that role in its
  course;
- joining a shared workspace needs the course: enrolled in it, not blocked
  from the activity and, for a student, once it has opened -- or a platform
  admin. A student can't join another student's unless the activity is
  peer-to-peer; the course's assistant or instructor can;
- an enrollment carries a course role, `student` unless one is given.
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
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from routes.course_event import GetAllCourseEvents
from utils.base58 import encode_uuid
from utils.time import now

from fastapi import status
from sqlmodel import select

from datetime import timedelta
from uuid import uuid4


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
        Workspace,
        WorkspaceSubscription,
    )


async def person(session: TestSession, *, platform_admin=False):
    return await add_user_and_get_auth_header(
        session, f"person-{uuid4().hex}", platform_admin=platform_admin
    )


async def enroll(session: TestSession, user: User, course: Course, role: CourseRole = "student"):
    await CourseEnrollment(user_id=user.id, course_id=course.id, role=role).create(session)


async def someone(session: TestSession, *in_courses: tuple[Course, CourseRole], platform_admin=False):
    """A new user, enrolled as given, and their auth header."""
    user, header = await person(session, platform_admin=platform_admin)
    for course, role in in_courses:
        await enroll(session, user, course, role)
    return user, header


async def course_with_events(session: TestSession, *days_from_now: int, peer_to_peer=False):
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    events = [
        await CourseEvent(
            name=f"Event {uuid4().hex[:8]}",
            course_id=course.id,
            description="",
            chat_endpoint="",
            peer_to_peer=peer_to_peer,
            released_at=now() + timedelta(days=days),
        ).create(session)
        for days in days_from_now
    ]
    return course, events


async def listed(test_client: TestClient, header, course: Course):
    response = await test_client.get("/course-event/all", headers=header)
    assert response.status_code == status.HTTP_200_OK
    courses = GetAllCourseEvents.Response(**response.json()).courses
    return {
        entry.id: entry
        for listed_course in courses
        if listed_course.id == encode_uuid(course.id)
        for entry in listed_course.activities
    }


async def test_each_course_is_listed_apart_with_the_askers_role_in_it(
    test_client: TestClient, test_session: TestSession
):
    """Somebody can be a student in one course and staff of another, and the
    workspace page lists both for them, and a course with no activities yet."""
    await tables(test_session)
    learning, (opens_later,) = await course_with_events(test_session, 3)
    teaching, (not_yet,) = await course_with_events(test_session, 3)
    empty_course = await Course(name=f"Course {uuid4().hex}", description="").create(test_session)
    await CourseEventSlug(course_event_id=opens_later.id, slug=f"later-{uuid4().hex[:8]}").create(test_session)
    _, header = await someone(test_session, (learning, "student"), (teaching, "instructor"), (empty_course, "student"))

    response = await test_client.get("/course-event/all", headers=header)
    courses = {course.id: course for course in GetAllCourseEvents.Response(**response.json()).courses}

    assert set(courses) == {encode_uuid(c.id) for c in (learning, teaching, empty_course)}
    as_student, as_staff, empty = (courses[encode_uuid(c.id)] for c in (learning, teaching, empty_course))
    assert (as_student.role, as_student.administers) == ("student", False)
    assert (as_staff.role, as_staff.administers) == ("instructor", True)
    assert [(a.available, a.slug) for a in as_student.activities] == [(False, (await slug_of(test_session, opens_later)))]
    assert [(a.id, a.available, a.slug) for a in as_staff.activities] == [(encode_uuid(not_yet.id), True, None)]
    assert (empty.role, empty.activities) == ("student", [])


async def slug_of(session: TestSession, event: CourseEvent) -> str:
    return (await session.exec(select(CourseEventSlug.slug).where(CourseEventSlug.course_event_id == event.id))).one()


async def test_the_admin_page_answers_platform_admins_and_course_staff(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, _ = await course_with_events(test_session)

    people = {
        "platform admin": await someone(test_session, platform_admin=True),
        "instructor": await someone(test_session, (course, "instructor")),
        "assistant": await someone(test_session, (course, "assistant")),
        "student": await someone(test_session, (course, "student")),
        "enrolled nowhere": await someone(test_session),
    }
    answers = {}
    for who, (_, header) in people.items():
        response = await test_client.get("/admin/check", headers=header)
        answers[who] = (
            response.status_code,
            response.json() if response.status_code == 200 else None,
        )
    assert answers == {
        "platform admin": (200, {"platform_admin": True}),
        "instructor": (200, {"platform_admin": False}),
        "assistant": (200, {"platform_admin": False}),
        "student": (403, None),
        "enrolled nowhere": (403, None),
    }


async def test_running_the_platform_is_for_platform_admins_only(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, _ = await course_with_events(test_session)
    student, _ = await someone(test_session, (course, "student"))

    def calls():
        enrollment = {"user_id": encode_uuid(student.id), "course_id": encode_uuid(course.id)}
        return [
            ("post", "/admin/course/create", {"json": {"name": f"New {uuid4().hex}"}}),
            ("post", "/admin/user/create", {"json": {"email": f"new-{uuid4().hex}@example.edu"}}),
            ("post", "/admin/user/enroll", {"json": enrollment}),
            ("post", "/admin/user/enroll/drop", {"json": enrollment}),
            ("get", "/admin/user/id", {"params": {"email": f"nobody-{uuid4().hex}"}}),
            ("get", "/admin/encode", {"params": {"uuid": str(uuid4())}}),
            ("get", "/admin/decode", {"params": {"encoded": encode_uuid(uuid4())}}),
        ]

    for role in ("student", "assistant", "instructor"):
        _, header = await someone(test_session, (course, role))
        for method, path, kwargs in calls():
            response = await getattr(test_client, method)(path, headers=header, **kwargs)
            assert (role, path, response.status_code) == (role, path, status.HTTP_403_FORBIDDEN)

    _, admin = await someone(test_session, platform_admin=True)
    for method, path, kwargs in calls():
        response = await getattr(test_client, method)(path, headers=admin, **kwargs)
        # the made-up email in /user/id is a 404: past the gate
        assert (path, response.status_code) in {(path, 200), (path, 404)}, (path, response.text)


async def test_only_students_wait_for_an_activitys_release_and_only_in_that_course(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, (a_past, a_future) = await course_with_events(test_session, -1, 7)
    b, (b_past, b_future) = await course_with_events(test_session, -1, 7)

    def early(entries, event):
        return entries[encode_uuid(event.id)].available

    # staff of A, student in B
    _, header = await someone(test_session, (a, "instructor"), (b, "student"))
    in_a, in_b = await listed(test_client, header, a), await listed(test_client, header, b)
    assert early(in_a, a_past) and early(in_b, b_past)
    assert (early(in_a, a_future), early(in_b, b_future)) == (True, False)

    _, header = await someone(test_session, (a, "assistant"))
    assert early(await listed(test_client, header, a), a_future) is True

    _, header = await someone(test_session, (a, "student"))
    assert early(await listed(test_client, header, a), a_future) is False

    # a platform admin is nobody's student, whatever their enrollment says
    _, header = await someone(test_session, (b, "student"), platform_admin=True)
    assert early(await listed(test_client, header, b), b_future) is True


async def test_a_block_on_a_role_hides_the_activity_from_that_role_in_its_course(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    a, (open_event, no_students, no_assistants) = await course_with_events(
        test_session, -1, -1, -1
    )
    b, _ = await course_with_events(test_session)
    await CourseEventRoleAccessBlock(course_event_id=no_students.id, role="student").create(
        test_session
    )
    await CourseEventRoleAccessBlock(
        course_event_id=no_assistants.id, role="assistant"
    ).create(test_session)

    async def sees(*in_courses, platform_admin=False):
        _, header = await someone(test_session, *in_courses, platform_admin=platform_admin)
        ids = await listed(test_client, header, a)
        return {
            name
            for name, event in (
                ("open", open_event),
                ("no students", no_students),
                ("no assistants", no_assistants),
            )
            if encode_uuid(event.id) in ids
        }

    assert await sees((a, "student")) == {"open", "no assistants"}
    assert await sees((a, "assistant")) == {"open", "no students"}
    assert await sees((a, "instructor")) == {"open", "no students", "no assistants"}
    # an assistant somewhere else is a student here
    assert await sees((a, "student"), (b, "assistant")) == {"open", "no assistants"}
    # blocks go by the role in the course, for a platform admin too
    assert await sees((a, "student"), platform_admin=True) == {"open", "no assistants"}


async def test_who_may_join_a_shared_workspace(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, (solo,) = await course_with_events(test_session, -1)
    pairs = await CourseEvent(
        name=f"Pairs {uuid4().hex[:8]}",
        course_id=course.id,
        description="",
        chat_endpoint="",
        peer_to_peer=True,
        released_at=now() - timedelta(days=1),
    ).create(test_session)
    later = await CourseEvent(
        name=f"Later {uuid4().hex[:8]}",
        course_id=course.id,
        description="",
        chat_endpoint="",
        peer_to_peer=True,
        released_at=now() + timedelta(days=7),
    ).create(test_session)
    elsewhere, _ = await course_with_events(test_session)

    async def workspace_of(event: CourseEvent, *in_courses, shared=True):
        owner, _ = await someone(test_session, *in_courses)
        workspace = await Workspace(
            name="w", user_id=owner.id, course_event_id=event.id
        ).create(test_session)
        if shared:
            await workspace.share(test_session)
        return workspace

    async def join(workspace: Workspace, *in_courses, platform_admin=False, blocked=False) -> int:
        user, header = await someone(test_session, *in_courses, platform_admin=platform_admin)
        if blocked:
            await CourseEventUserAccessBlock(
                course_event_id=workspace.course_event_id, user_id=user.id
            ).create(test_session)
        response = await test_client.post(
            "/workspace/subscribe",
            headers=header,
            json={"workspace_id": encode_uuid(workspace.id)},
        )
        return response.status_code

    ok, refused = status.HTTP_200_OK, status.HTTP_400_BAD_REQUEST
    not_in_course = status.HTTP_403_FORBIDDEN

    # a student's shared workspace in an activity that isn't peer-to-peer
    students_solo = await workspace_of(solo, (course, "student"))
    assert {
        "student": await join(students_solo, (course, "student")),
        "assistant": await join(students_solo, (course, "assistant")),
        "instructor": await join(students_solo, (course, "instructor")),
        "platform admin": await join(students_solo, platform_admin=True),
        "instructor elsewhere": await join(students_solo, (elsewhere, "instructor")),
        "instructor elsewhere, student here": await join(
            students_solo, (course, "student"), (elsewhere, "instructor")
        ),
    } == {
        "student": refused,
        "assistant": ok,
        "instructor": ok,
        "platform admin": ok,
        "instructor elsewhere": not_in_course,
        "instructor elsewhere, student here": refused,
    }

    # in a peer-to-peer activity, students may join one another -- if they
    # are in the course and may open the activity
    students_pairs = await workspace_of(pairs, (course, "student"))
    assert {
        "student": await join(students_pairs, (course, "student")),
        "somebody not enrolled": await join(students_pairs),
        "a student elsewhere": await join(students_pairs, (elsewhere, "student")),
        "a student blocked from it": await join(students_pairs, (course, "student"), blocked=True),
    } == {
        "student": ok,
        "somebody not enrolled": not_in_course,
        "a student elsewhere": not_in_course,
        "a student blocked from it": not_in_course,
    }

    # before an activity opens, its staff may join; its students wait
    instructors_later = await workspace_of(later, (course, "instructor"))
    assert {
        "student": await join(instructors_later, (course, "student")),
        "assistant": await join(instructors_later, (course, "assistant")),
    } == {"student": not_in_course, "assistant": ok}

    # the course's instructor's shared workspace: any student may join
    instructors_solo = await workspace_of(solo, (course, "instructor"))
    assert await join(instructors_solo, (course, "student")) == ok

    # somebody who staffs another course is a student here, as an owner too
    elsewheres_solo = await workspace_of(solo, (course, "student"), (elsewhere, "instructor"))
    assert await join(elsewheres_solo, (course, "student")) == refused

    # nobody joins a workspace that isn't shared
    private = await workspace_of(pairs, (course, "student"), shared=False)
    assert {
        await join(private, (course, "student")),
        await join(private, (course, "instructor")),
        await join(private, platform_admin=True),
    } == {refused}


async def test_an_enrollment_carries_a_course_role(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, _ = await course_with_events(test_session)
    student, _ = await person(test_session)
    _, admin = await someone(test_session, platform_admin=True)
    student_id, course_id = student.id, course.id
    ids = {"user_id": encode_uuid(student_id), "course_id": encode_uuid(course_id)}

    async def role_now():
        rows = (
            await test_session.exec(
                select(CourseEnrollment.role).where(
                    CourseEnrollment.user_id == student_id,
                    CourseEnrollment.course_id == course_id,
                )
            )
        ).all()
        return list(rows)

    first = await test_client.post("/admin/user/enroll", headers=admin, json=ids)
    assert first.status_code == 200
    assert await role_now() == ["student"]

    again = await test_client.post(
        "/admin/user/enroll", headers=admin, json={**ids, "role": "instructor"}
    )
    assert again.status_code == 200
    assert again.json()["id"] == first.json()["id"]
    test_session.expire_all()
    assert await role_now() == ["instructor"]

    wrong = await test_client.post(
        "/admin/user/enroll", headers=admin, json={**ids, "role": "admin"}
    )
    assert wrong.status_code == 422
    test_session.expire_all()
    assert await role_now() == ["instructor"]


async def test_a_platform_admin_is_made_only_when_asked_for(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    _, admin = await someone(test_session, platform_admin=True)
    email = f"new-{uuid4().hex}@example.edu"

    async def flag():
        test_session.expire_all()
        return (
            await test_session.exec(select(User.platform_admin).where(User.email == email))
        ).one()

    async def create(**extra):
        response = await test_client.post(
            "/admin/user/create", headers=admin, json={"email": email, **extra}
        )
        assert response.status_code == 200, response.text

    await create()
    assert await flag() is False
    await create(platform_admin=True)
    assert await flag() is True
    # a roster import names nobody's platform role, and changes none
    await create()
    assert await flag() is True
    await create(platform_admin=False)
    assert await flag() is False

