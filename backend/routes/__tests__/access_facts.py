"""`filesystems.access` decides in one statement exactly what the rule, asked
one query at a time (`access_to_by_queries`), decides.

Every person below against every workspace below, in a course that has
everything the rule looks at: an activity released and one not, blocks by name
and by role, peer-to-peer on and off, read-only-for-others, guest links allowed
and not, all five kinds, and a tutor workspace beside another tutor workspace
(the shape the one statement hands back to the long way).
"""

from datetime import timedelta
from uuid import UUID, uuid4

from sqlmodel import select

from conftest import TestSession
from database.models.course_activity import (
    ActivityRoleAccessBlock,
    ActivityUserAccessBlock,
    CourseActivity,
    WorkspaceConfig,
)
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from utils.time import now


async def test_one_statement_decides_as_the_rule_does(test_session: TestSession):
    await tables(test_session)
    course, released, unreleased = await a_course(test_session)
    peer = await CourseActivity(
        name=f"peer {uuid4().hex[:6]}", course_id=course.id, released_at=now() - timedelta(days=1),
        peer_to_peer=True, workspace_config=WorkspaceConfig(guest_links=True),
    ).create(test_session)
    other_course, other_event, _ = await a_course(test_session)

    student, _ = await someone(test_session, (course, "student"))
    classmate, _ = await someone(test_session, (course, "student"))
    assistant, _ = await someone(test_session, (course, "assistant"))
    instructor, _ = await someone(test_session, (course, "instructor"))
    admin, _ = await someone(test_session, platform_admin=True)
    stranger, _ = await someone(test_session, (other_course, "student"))
    blocked, _ = await someone(test_session, (course, "student"))
    guest, _ = await someone(test_session)
    await ActivityUserAccessBlock(activity_id=released.id, user_id=blocked.id).create(test_session)
    await ActivityRoleAccessBlock(activity_id=unreleased.id, role="assistant").create(test_session)
    people = [student, classmate, assistant, instructor, admin, stranger, blocked, guest]

    workspaces: list[Workspace] = []
    for event in (released, unreleased, peer):
        for owner in (student, classmate, blocked):
            work = await work_of(test_session, owner, event)
            workspaces.append(work)
            for joiner in people:
                if joiner.id != owner.id:
                    await WorkspaceSubscription(
                        user_id=joiner.id, workspace_id=work.id, by_guest_link=joiner.id == guest.id
                    ).create(test_session)
    workspaces[-1].force_readonly_for_others = True
    test_session.add(workspaces[-1])
    await test_session.commit()
    for kind, scope in (
        ("course", {"course_id": course.id}),
        ("course", {"course_id": other_course.id}),
        ("activity", {"activity_id": released.id}),
        ("activity", {"activity_id": unreleased.id}),
        ("activity", {"activity_id": other_event.id}),
        ("memory", {"course_id": course.id, "user_id": student.id}),
        ("tutor", {"for_workspace_id": workspaces[0].id, "user_id": student.id}),
        ("tutor", {"for_workspace_id": workspaces[3].id, "user_id": classmate.id}),
    ):
        made = await filesystems.ensure_workspace(test_session, kind, **scope)  # type: ignore[arg-type]
        workspaces.append((await test_session.exec(select(Workspace).where(Workspace.id == made))).one())
    beside_a_tutor = await filesystems.ensure_workspace(
        test_session, "tutor", for_workspace_id=workspaces[-1].id, user_id=student.id
    )
    workspaces.append((await test_session.exec(select(Workspace).where(Workspace.id == beside_a_tutor))).one())

    decided = 0
    answers: set[str | None] = set()
    references: dict[UUID, list[str | None]] = {}
    for workspace in workspaces:
        for person in people:
            reference = await filesystems.access_to_by_queries(test_session, person.id, workspace)
            assert await filesystems.access(test_session, person.id, workspace.id) == reference, (
                workspace.kind, workspace.id, person.id
            )
            assert await filesystems.access_to(test_session, person.id, workspace) == reference
            decided += 1
            answers.add(reference)
            references.setdefault(person.id, []).append(reference)
    # and all of them at once, as the tutor asks about a course's activities
    for person in people:
        assert await filesystems.access_to_each(test_session, person.id, workspaces) == references[person.id]
    assert await filesystems.access_to_each(test_session, student.id, []) == []
    # and for a probe never saved, as the tutor builds them
    for person in people:
        probe = Workspace(kind="activity", name="", activity_id=unreleased.id)
        assert await filesystems.access_to(test_session, person.id, probe) == (
            await filesystems.access_to_by_queries(test_session, person.id, probe)
        )
    assert answers == {None, "read", "write"}
    assert decided == len(workspaces) * len(people)
    assert await filesystems.access(test_session, student.id, uuid4()) is None
