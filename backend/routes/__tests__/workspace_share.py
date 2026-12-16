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
