"""Every kind of file system, and who may read or write each (`routes/filesystems.py`).

- the database holds each kind to its own scope, and to one per scope, even
  when two requests make the same one at once;
- who may read and who may write each kind, by course role;
- somebody who may only read is refused every change, through every door:
  a transaction, an outbox, the files route, a room;
- a room token is read-only for a reader;
- only a person's work is shared, joined or made read-only;
- a person's work is reached only while the course lets its holder in:
  somebody unenrolled, or blocked, loses it from the next request, its owner
  included, and the tutor's folders go with the course too.

Who may get in by a guest link, with no course at all, is in
`routes/__tests__/guest_links.py`.
"""

import asyncio
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.course_activity import (
    CourseActivity,
    ActivityRoleAccessBlock,
    ActivitySlug,
    ActivityUserAccessBlock,
)
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import Database
from database.sqlmodel_utils.management import create_tables_for_models
from routes import filesystems
from routes.__tests__.fixture import add_user_and_get_auth_header
from routes.collaboration import may_enter
from utils.base58 import encode_uuid
from utils.time import now
from wsfs import models as wsfs
from wsfs.contract import Refusal
from wsfs.minted import mint


async def tables(session: TestSession):
    await create_tables_for_models(
        session,
        User,
        Course,
        CourseActivity,
        CourseEnrollment,
        ActivityRoleAccessBlock,
        ActivityUserAccessBlock,
        ActivitySlug,
        Workspace,
        WorkspaceSubscription,
        *wsfs.TABLES,
    )


async def someone(session: TestSession, *in_courses: tuple[Course, CourseRole], platform_admin=False):
    """A new user, enrolled as given, and their auth header."""
    user, header = await add_user_and_get_auth_header(
        session, f"person-{uuid4().hex}", platform_admin=platform_admin
    )
    for course, role in in_courses:
        await CourseEnrollment(user_id=user.id, course_id=course.id, role=role).create(session)
    return user, header


async def a_course(session: TestSession):
    """A course with an open activity and one not released yet."""
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)

    async def event(days: int):
        return await CourseActivity(
            name=f"Event {uuid4().hex[:8]}",
            course_id=course.id,
            released_at=now() + timedelta(days=days),
        ).create(session)

    return course, await event(-1), await event(7)


async def work_of(session: TestSession, owner: User, event: CourseActivity) -> Workspace:
    workspace = await Workspace(name="w", user_id=owner.id, activity_id=event.id).create(session)
    await WorkspaceSubscription(user_id=owner.id, workspace_id=workspace.id).create(session)
    return workspace


async def test_the_database_holds_each_kind_to_its_own_scope(test_session: TestSession):
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))
    classmate, _ = await someone(test_session, (course, "student"))
    work = await work_of(test_session, student, event)
    # Plain ids: a rollback expires every object the session holds.
    course, event, student, classmate, work = course.id, event.id, student.id, classmate.id, work.id

    async def refused(**columns) -> bool:
        try:
            await test_session.exec(  # type: ignore[call-overload]
                Workspace.__table__.insert().values(id=uuid4(), name="x", **columns)  # type: ignore[attr-defined]
            )
            await test_session.commit()
            return False
        except IntegrityError:
            await test_session.rollback()
            return True

    assert {
        "work without an owner": await refused(kind="work", activity_id=event),
        "course with an owner": await refused(kind="course", course_id=course, user_id=student),
        "activity with a course": await refused(
            kind="activity", activity_id=event, course_id=course
        ),
        "tutor without its person": await refused(kind="tutor", for_workspace_id=work),
        "memory without its course": await refused(kind="memory", user_id=student),
        "a kind there isn't": await refused(kind="notes", course_id=course),
        "course": await refused(kind="course", course_id=course),
        "activity": await refused(kind="activity", activity_id=event),
        "tutor": await refused(kind="tutor", for_workspace_id=work, user_id=student),
        "memory": await refused(kind="memory", course_id=course, user_id=student),
        "a second course": await refused(kind="course", course_id=course),
        "a second memory": await refused(kind="memory", course_id=course, user_id=student),
        "a second work": await refused(kind="work", activity_id=event, user_id=student),
        "a classmate's work": await refused(kind="work", activity_id=event, user_id=classmate),
    } == {
        "work without an owner": True,
        "course with an owner": True,
        "activity with a course": True,
        "tutor without its person": True,
        "memory without its course": True,
        "a kind there isn't": True,
        "course": False,
        "activity": False,
        "tutor": False,
        "memory": False,
        "a second course": True,
        "a second memory": True,
        "a second work": True,
        "a classmate's work": False,
    }


async def test_made_twice_at_once_is_made_once(test_session: TestSession, test_db: Database):
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))

    async def make(kind, **scope) -> UUID:
        async with test_db.session() as session:
            return await filesystems.ensure_workspace(session, kind, **scope)

    for kind, scope in [
        ("course", {"course_id": course.id}),
        ("memory", {"course_id": course.id, "user_id": student.id}),
    ]:
        ids = await asyncio.gather(*(make(kind, **scope) for _ in range(6)))
        assert len(set(ids)) == 1
        rows = (
            await test_session.exec(select(Workspace.id).where(Workspace.kind == kind).where(Workspace.course_id == course.id))
        ).all()
        assert rows == [ids[0]]
        assert await make(kind, **scope) == ids[0]

    with pytest.raises(ValueError):
        await filesystems.ensure_workspace(test_session, "memory", course_id=course.id)
    with pytest.raises(ValueError):
        await filesystems.ensure_workspace(test_session, "work", activity_id=uuid4(), user_id=uuid4())


async def test_who_may_read_and_write_each_kind(test_session: TestSession):
    await tables(test_session)
    course, open_event, later_event = await a_course(test_session)
    elsewhere, _, _ = await a_course(test_session)

    ana, _ = await someone(test_session, (course, "student"))
    ben, _ = await someone(test_session, (course, "student"))
    assistant, _ = await someone(test_session, (course, "assistant"))
    instructor, _ = await someone(test_session, (course, "instructor"))
    admin, _ = await someone(test_session, platform_admin=True)
    staff_elsewhere, _ = await someone(test_session, (course, "student"), (elsewhere, "instructor"))
    stranger, _ = await someone(test_session, (elsewhere, "student"))
    blocked_student, _ = await someone(test_session, (course, "student"))
    await ActivityUserAccessBlock(activity_id=open_event.id, user_id=blocked_student.id).create(test_session)

    anas_work = await work_of(test_session, ana, open_event)
    ids = {
        "course": await filesystems.ensure_workspace(test_session, "course", course_id=course.id),
        "open activity": await filesystems.ensure_workspace(test_session, "activity", activity_id=open_event.id),
        "later activity": await filesystems.ensure_workspace(test_session, "activity", activity_id=later_event.id),
        "ana's tutor": await filesystems.ensure_workspace(
            test_session, "tutor", for_workspace_id=anas_work.id, user_id=ana.id
        ),
        "ana's memory": await filesystems.ensure_workspace(
            test_session, "memory", course_id=course.id, user_id=ana.id
        ),
    }

    async def table(person: User) -> dict[str, str | None]:
        return {
            name: await filesystems.access(test_session, person.id, workspace)
            for name, workspace in ids.items()
        }

    assert await table(ana) == {
        "course": "read",
        "open activity": "read",
        "later activity": None,
        "ana's tutor": "read",
        "ana's memory": "read",
    }
    assert await table(ben) == {
        "course": "read",
        "open activity": "read",
        "later activity": None,
        "ana's tutor": None,
        "ana's memory": None,
    }
    staff = {name: "write" for name in ids}
    assert await table(assistant) == staff
    assert await table(instructor) == staff
    assert await table(admin) == staff
    assert await table(staff_elsewhere) == await table(ben)
    assert await table(stranger) == {name: None for name in ids}
    assert (await table(blocked_student))["open activity"] is None
    assert await filesystems.access(test_session, ana.id, uuid4()) is None

    # A person's work: whoever joined it writes it, unless its owner made it
    # read-only for others; being in the course gives nobody access without
    # joining. A student in another's needs the activity to be peer-to-peer,
    # as joining did.
    assert await filesystems.access(test_session, ana.id, anas_work.id) == "write"
    assert await filesystems.access(test_session, instructor.id, anas_work.id) is None
    await WorkspaceSubscription(user_id=ben.id, workspace_id=anas_work.id).create(test_session)
    assert await filesystems.access(test_session, ben.id, anas_work.id) is None
    open_event.peer_to_peer = True
    test_session.add(open_event)
    await test_session.commit()
    assert await filesystems.access(test_session, ben.id, anas_work.id) == "write"
    anas_work.force_readonly_for_others = True
    await test_session.commit()
    assert await filesystems.access(test_session, ben.id, anas_work.id) == "read"
    assert await filesystems.access(test_session, ana.id, anas_work.id) == "write"

    # Nothing is cached: a role changed holds at once.
    enrollment = (
        await test_session.exec(
            select(CourseEnrollment).where(CourseEnrollment.user_id == ben.id)
        )
    ).one()
    enrollment.role = "assistant"
    await test_session.commit()
    assert (await table(ben))["ana's memory"] == "write"


def created(entry: UUID, name: str) -> dict:
    return {
        "op": "create",
        "transaction": str(mint()),
        "id": str(entry),
        "type": "file",
        "name": name,
        "content": {"type": "text", "content": "hello"},
    }


async def test_a_reader_is_refused_every_change(
    test_session: TestSession, test_client: TestClient
):
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    student, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    files = await filesystems.ensure_workspace(test_session, "course", course_id=course.id)
    at = f"/wsfs/workspaces/{files}"

    # Staff write the course's files ...
    write_response = await test_client.post(
        f"{at}/transactions", headers=instructors, json=created(uuid4(), "syllabus.md")
    )
    assert write_response.status_code == 200, write_response.text

    # ... and a student may read them,
    initialize_response = await test_client.post(f"{at}/initialize", headers=students, json={"outbox": []})
    assert initialize_response.status_code == 200, initialize_response.text
    assert [entry["name"] for entry in initialize_response.json()["entries"]] == ["syllabus.md"]

    # but changes nothing, by any door.
    refusal = await test_client.post(
        f"{at}/transactions", headers=students, json=created(uuid4(), "mine.md")
    )
    assert refusal.status_code == 409, refusal.text
    assert refusal.json()["reason"] == Refusal.READ_ONLY

    queued_create = created(uuid4(), "queued.md")
    replay = await test_client.post(
        f"{at}/initialize", headers=students, json={"outbox": [queued_create]}
    )
    assert replay.status_code == 200, replay.text
    assert replay.json()["rejected_transactions"] == [
        {"transaction": queued_create["transaction"], "reason": Refusal.READ_ONLY}
    ]
    assert [entry["name"] for entry in replay.json()["entries"]] == ["syllabus.md"]

    placement = await test_client.post(
        f"{at}/files", headers=students, json={"files": {"mine.md": "x"}}
    )
    assert placement.status_code == status.HTTP_403_FORBIDDEN

    entry = initialize_response.json()["entries"][0]["id"]
    for room_write in ("stored", "updates"):
        response = await test_client.post(
            f"{at}/rooms/{entry}/{room_write}", headers=students, json={}
        )
        assert response.status_code == status.HTTP_403_FORBIDDEN, room_write

    # A refused change is kept, as every refusal is: nothing typed is lost.
    kept = (
        await test_session.exec(
            select(wsfs.RefusedText.reason)
            .where(col(wsfs.RefusedText.workspace_id) == files)
            .where(col(wsfs.RefusedText.user_id) == student.id)
        )
    ).all()
    assert kept == [Refusal.READ_ONLY, Refusal.READ_ONLY]


async def test_only_whoever_wrote_a_draft_says_it_got_out(
    test_session: TestSession, test_client: TestClient
):
    """A stranded draft is the one sign that somebody's work never left their
    machine. A reader can see the list; were they to clear it, it would be gone
    for the person whose work it is."""
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    _, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    files = await filesystems.ensure_workspace(test_session, "course", course_id=course.id)
    at = f"/wsfs/workspaces/{files}"
    entry = uuid4()
    create = created(entry, "syllabus.md")
    _ = await test_client.post(f"{at}/transactions", headers=instructors, json=create)
    draft = {
        "op": "write",
        "transaction": str(mint()),
        "id": str(entry),
        "content_version": create["transaction"],
        "content": {"type": "text", "content": "typed on a train"},
        "draft": True,
    }
    kept = await test_client.post(f"{at}/transactions", headers=instructors, json=draft)
    assert kept.status_code == 200, kept.text

    async def stranded() -> list[str]:
        answer = await test_client.get(f"{at}/drafts", headers=instructors)
        return [one["transaction"] for one in answer.json()["drafts"]]

    named = {"transactions": [draft["transaction"]]}
    assert await stranded() == named["transactions"]
    _ = await test_client.post(f"{at}/drafts/cleared", headers=students, json=named)
    assert await stranded() == named["transactions"]
    _ = await test_client.post(f"{at}/drafts/cleared", headers=instructors, json=named)
    assert await stranded() == []


async def test_a_readers_run_is_recorded_with_its_picture_in_it(
    test_session: TestSession, test_client: TestClient
):
    """Reading is running too: what somebody ran in a workspace they may not
    change is kept, and its plot with it when the plot could not be stored
    beside it (`frontend/src/lib/workspace/recording.ts`)."""
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    _, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    files = await filesystems.ensure_workspace(test_session, "course", course_id=course.id)
    at = f"/wsfs/workspaces/{files}"
    main = created(uuid4(), "plot.py")
    assert (await test_client.post(f"{at}/transactions", headers=instructors, json=main)).status_code == 200

    snapshot, run = str(mint()), str(mint())
    versions = {f"{part}_version": main["transaction"] for part in ("name", "parent", "deleted", "content")}
    outputs = [{"output_type": "display_data", "metadata": {}, "data": {"image/png": "YSBwbG90"}}]
    for request in (
        {"op": "snapshot", "transaction": snapshot, "id": main["id"], "entries": [{"id": main["id"], **versions}]},
        {"op": "execute", "transaction": run, "id": main["id"], "snapshot": snapshot, "outputs": outputs, "ok": True},
    ):
        response = await test_client.post(f"{at}/transactions", headers=students, json=request)
        assert response.status_code == 200, response.text

    recorded = await test_client.get(f"{at}/entries/{main['id']}/executions", headers=students)
    assert [(one["transaction"], one["outputs"]) for one in recorded.json()["executions"]] == [(run, outputs)]


async def test_a_room_is_entered_read_only_by_a_reader(
    test_session: TestSession, test_client: TestClient
):
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))
    instructor, instructors = await someone(test_session, (course, "instructor"))
    stranger, _ = await someone(test_session)
    files = await filesystems.ensure_workspace(test_session, "activity", activity_id=event.id)
    entry = uuid4()
    write_response = await test_client.post(
        f"/wsfs/workspaces/{files}/transactions",
        headers=instructors,
        json=created(entry, "guide.md"),
    )
    assert write_response.status_code == 200, write_response.text

    assert await may_enter(instructor.id, str(entry)) is True
    assert await may_enter(instructor.id, str(entry), to_write=True) is True
    assert await may_enter(student.id, str(entry)) is False
    with pytest.raises(HTTPException) as refusal:
        await may_enter(student.id, str(entry), to_write=True)
    assert refusal.value.status_code == status.HTTP_403_FORBIDDEN
    with pytest.raises(HTTPException):
        await may_enter(stranger.id, str(entry))


async def test_only_a_persons_work_is_shared_joined_or_made_read_only(
    test_session: TestSession, test_client: TestClient
):
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    student, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    memory = await filesystems.ensure_workspace(test_session, "memory", course_id=course.id, user_id=student.id)
    files = await filesystems.ensure_workspace(test_session, "course", course_id=course.id)

    for header, route, workspace, extra in [
        (students, "/workspace/share", memory, {}),
        (students, "/workspace/set-readonly", memory, {"readonly": False}),
        (instructors, "/workspace/subscribe", memory, {}),
        (students, "/workspace/subscribe", files, {}),
    ]:
        response = await test_client.post(
            route, headers=header, json={"workspace_id": encode_uuid(workspace), **extra}
        )
        assert response.status_code == status.HTTP_400_BAD_REQUEST, (route, response.text)


async def test_opening_each_kind_of_files(test_session: TestSession, test_client: TestClient):
    await tables(test_session)
    course, event, later = await a_course(test_session)
    await ActivitySlug(activity_id=event.id, slug=f"lab-{uuid4().hex[:8]}").create(test_session)
    student, students = await someone(test_session, (course, "student"))
    other, others = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    _, strangers = await someone(test_session)
    await work_of(test_session, student, event)
    activity = encode_uuid(event.id)

    async def opened(header, kind: str, **query) -> tuple[int, dict]:
        response = await test_client.get(
            "/workspace/files", headers=header, params={"kind": kind, **query}
        )
        return response.status_code, response.json()

    async def made_here() -> int:
        """Workspaces made for this course or these two activities."""
        return len(
            (
                await test_session.exec(
                    select(Workspace.id).where(
                        (col(Workspace.course_id) == course.id)
                        | col(Workspace.activity_id).in_([event.id, later.id])
                    ).where(Workspace.kind != "work")
                )
            ).all()
        )

    # Refused before anything is made.
    assert (await opened(strangers, "course", activity=activity))[0] == 403
    assert (await opened(students, "activity", activity=encode_uuid(later.id)))[0] == 403
    assert await made_here() == 0

    # The course's and the activity's: staff write, students read, one each.
    code, staffs_view = await opened(instructors, "course", activity=activity)
    assert code == 200, staffs_view
    assert (staffs_view["kind"], staffs_view["title"], staffs_view["readonly"]) == (
        "course", "Course files", False
    )
    code, students_view = await opened(students, "course", course=encode_uuid(course.id))
    assert code == 200, students_view
    assert students_view["readonly"] is True
    assert students_view["workspace_id"] == staffs_view["workspace_id"]
    assert students_view["new"] is False and staffs_view["new"] is True
    assert (await opened(students, "activity", activity=activity))[1]["readonly"] is True

    # The tutor's notes and the memory: the person reads their own, staff
    # name whose, and another student is refused.
    code, notes = await opened(students, "tutor", activity=activity)
    assert code == 200, notes
    assert (notes["title"], notes["readonly"]) == ("Your tutor's notes", True)
    code, theirs = await opened(instructors, "tutor", activity=activity, user=encode_uuid(student.id))
    assert code == 200, theirs
    assert theirs["workspace_id"] == notes["workspace_id"]
    assert theirs["title"] == f"Tutor's notes on {student.email}" and theirs["readonly"] is False
    assert (await opened(others, "memory", activity=activity, user=encode_uuid(student.id)))[0] == 403
    assert (await opened(others, "tutor", activity=activity))[0] == 404  # no work yet
    assert (await opened(students, "memory", activity=activity))[1]["title"] == "What your tutors remember"

    # Missing what to open by.
    assert (await opened(students, "activity"))[0] == 400


async def drop(session: TestSession, user: User, course: Course) -> None:
    """Take somebody out of a course: their enrollment goes."""
    enrollment = (
        await session.exec(
            select(CourseEnrollment)
            .where(CourseEnrollment.user_id == user.id)
            .where(CourseEnrollment.course_id == course.id)
        )
    ).one()
    await session.delete(enrollment)
    await session.commit()


async def test_a_joiner_unenrolled_later_loses_the_workspace(
    test_session: TestSession, test_client: TestClient
):
    """Joining needs the course, and so does staying: the subscription stays,
    but every door refuses it from the next request."""
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    await ActivitySlug(activity_id=event.id, slug=f"lab-{uuid4().hex[:8]}").create(test_session)
    owner, _ = await someone(test_session, (course, "student"))
    assistant, assistants = await someone(test_session, (course, "assistant"))
    work = await work_of(test_session, owner, event)
    await work.share(test_session)
    join_response = await test_client.post(
        "/workspace/subscribe", headers=assistants, json={"workspace_id": encode_uuid(work.id)}
    )
    assert join_response.status_code == status.HTTP_200_OK, join_response.text
    assert await filesystems.access(test_session, assistant.id, work.id) == "write"

    async def doors() -> dict[str, int]:
        """What each way into the workspace answers the assistant."""
        listing = await test_client.get("/workspace/subscribed", headers=assistants)
        return {
            "files": (
                await test_client.post(
                    f"/wsfs/workspaces/{work.id}/initialize", headers=assistants, json={"outbox": []}
                )
            ).status_code,
            "workspace": (
                await test_client.get(
                    "/workspace/", headers=assistants, params={"workspace_id": encode_uuid(work.id)}
                )
            ).status_code,
            "listed": len(listing.json()["byCourse"]),
        }

    assert await doors() == {"files": 200, "workspace": 200, "listed": 1}

    await drop(test_session, assistant, course)

    assert await filesystems.access(test_session, assistant.id, work.id) is None
    assert await doors() == {"files": 403, "workspace": 403, "listed": 0}
    # The subscription is still there: enrolled again, they are back.
    assert (
        await test_session.exec(
            select(WorkspaceSubscription.id).where(WorkspaceSubscription.user_id == assistant.id)
        )
    ).first() is not None


async def test_the_owner_unenrolled_or_blocked_loses_their_own_work(test_session: TestSession):
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    owner, _ = await someone(test_session, (course, "student"))
    blocked_student, _ = await someone(test_session, (course, "student"))
    admin, _ = await someone(test_session, platform_admin=True)
    owners_work = await work_of(test_session, owner, event)
    blockeds_work = await work_of(test_session, blocked_student, event)
    admins_work = await work_of(test_session, admin, event)

    assert await filesystems.access(test_session, owner.id, owners_work.id) == "write"
    await drop(test_session, owner, course)
    assert await filesystems.access(test_session, owner.id, owners_work.id) is None

    assert await filesystems.access(test_session, blocked_student.id, blockeds_work.id) == "write"
    await ActivityUserAccessBlock(activity_id=event.id, user_id=blocked_student.id).create(test_session)
    assert await filesystems.access(test_session, blocked_student.id, blockeds_work.id) is None

    # A platform admin administers every course, enrolled or not.
    assert await filesystems.access(test_session, admin.id, admins_work.id) == "write"


async def test_a_students_work_waits_for_its_activity_to_open(test_session: TestSession):
    """Work in an activity not open yet (one moved later, say) is closed to
    its students until it opens; its staff's is open."""
    await tables(test_session)
    course, _, later = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))
    instructor, _ = await someone(test_session, (course, "instructor"))
    students_work = await work_of(test_session, student, later)
    instructors_work = await work_of(test_session, instructor, later)

    assert await filesystems.access(test_session, student.id, students_work.id) is None
    assert await filesystems.access(test_session, instructor.id, instructors_work.id) == "write"


async def test_the_tutors_folders_are_for_people_in_the_course(test_session: TestSession):
    """Somebody's own `/tutor` and `/memory` are theirs to read while they
    are enrolled; out of the course, nobody but its staff reads them."""
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))
    work = await work_of(test_session, student, event)
    notes = await filesystems.ensure_workspace(test_session, "tutor", for_workspace_id=work.id, user_id=student.id)
    memory = await filesystems.ensure_workspace(test_session, "memory", course_id=course.id, user_id=student.id)
    assert await filesystems.access(test_session, student.id, notes) == "read"
    assert await filesystems.access(test_session, student.id, memory) == "read"

    await drop(test_session, student, course)

    assert await filesystems.access(test_session, student.id, notes) is None
    assert await filesystems.access(test_session, student.id, memory) is None
