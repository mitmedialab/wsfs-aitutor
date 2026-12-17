"""Sharing a workspace is its owner's to do, as making it read-only is."""

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent
from database.models.user import User
from database.models.workspace import Workspace
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from utils.base58 import encode_uuid

from fastapi import status
from sqlmodel import select

from uuid import uuid4


async def unshared_workspace(session: TestSession):
    await create_tables_for_models(
        session, User, Course, CourseEnrollment, CourseEvent, Workspace
    )
    owner, header = await add_user_and_get_auth_header(session, f"owner-{uuid4().hex}")
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    event = await CourseEvent(
        name="Event", course_id=course.id, description="", chat_endpoint=""
    ).create(session)
    workspace = await Workspace(
        name="w", user_id=owner.id, course_event_id=event.id
    ).create(session)
    return workspace, header


async def shared(session: TestSession, workspace: Workspace) -> bool:
    return (
        await session.exec(select(Workspace.shared).where(Workspace.id == workspace.id))
    ).one()


async def share(client: TestClient, header, workspace_id: str):
    return await client.post(
        "/workspace/share", headers=header, json={"workspace_id": workspace_id}
    )


async def test_the_owner_shares_their_workspace(
    test_client: TestClient, test_session: TestSession
):
    workspace, owner = await unshared_workspace(test_session)

    response = await share(test_client, owner, encode_uuid(workspace.id))
    assert response.status_code == status.HTTP_204_NO_CONTENT
    assert await shared(test_session, workspace)

    again = await share(test_client, owner, encode_uuid(workspace.id))
    assert again.status_code == status.HTTP_204_NO_CONTENT


async def test_nobody_else_can_share_it(
    test_client: TestClient, test_session: TestSession
):
    """Not a classmate, not the course's instructor, not a platform admin."""
    workspace, _ = await unshared_workspace(test_session)
    course_id = (
        await test_session.exec(
            select(CourseEvent.course_id).where(
                CourseEvent.id == workspace.course_event_id
            )
        )
    ).one()

    for who, course_role, platform_admin in (
        ("classmate", "student", False),
        ("instructor", "instructor", False),
        ("platform admin", None, True),
    ):
        user, header = await add_user_and_get_auth_header(
            test_session, f"{who.replace(' ', '-')}-{uuid4().hex}@example.org", platform_admin
        )
        if course_role is not None:
            await CourseEnrollment(
                user_id=user.id, course_id=course_id, role=course_role
            ).create(test_session)
        response = await share(test_client, header, encode_uuid(workspace.id))
        assert (who, response.status_code) == (who, status.HTTP_403_FORBIDDEN)

    assert not await shared(test_session, workspace)


async def test_an_unknown_workspace_is_not_found(
    test_client: TestClient, test_session: TestSession
):
    _, header = await unshared_workspace(test_session)
    response = await share(test_client, header, encode_uuid(uuid4()))
    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_a_classmate_who_joined_is_out_once_peer_to_peer_is_turned_off(
    test_client: TestClient, test_session: TestSession
):
    """Joined while the activity let students into each other's work, a
    classmate keeps it only while it still does; staff joined are not
    students, and keep theirs."""
    from routes import filesystems
    from routes.__tests__.filesystems import someone, tables, work_of
    from routes.__tests__.roles import course_with_events

    await tables(test_session)
    course, [event] = await course_with_events(test_session, -1, peer_to_peer=True)
    student, students = await someone(test_session, (course, "student"))
    classmate, classmates = await someone(test_session, (course, "student"))
    assistant, assistants = await someone(test_session, (course, "assistant"))
    work = await work_of(test_session, student, event)
    await share(test_client, students, encode_uuid(work.id))
    for header in (classmates, assistants):
        join_response = await test_client.post(
            "/workspace/subscribe", headers=header, json={"workspace_id": encode_uuid(work.id)}
        )
        assert join_response.status_code == status.HTTP_200_OK, join_response.text
    assert await filesystems.access(test_session, classmate.id, work.id) == "write"

    event.peer_to_peer = False
    test_session.add(event)
    await test_session.commit()

    assert await filesystems.access(test_session, classmate.id, work.id) is None
    assert await filesystems.access(test_session, assistant.id, work.id) == "write"
    assert await filesystems.access(test_session, student.id, work.id) == "write"
    reopen_response = await test_client.get(
        "/workspace/", headers=classmates, params={"workspace_id": encode_uuid(work.id)}
    )
    assert reopen_response.status_code == status.HTTP_403_FORBIDDEN, reopen_response.text
