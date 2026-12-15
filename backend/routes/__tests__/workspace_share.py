"""Sharing a workspace is its owner's to do, as making it read-only is."""

from conftest import TestClient, TestSession
from database.models.course import Course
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
    await create_tables_for_models(session, User, Course, CourseEvent, Workspace)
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
    workspace, _ = await unshared_workspace(test_session)

    for role in ("student", "instructor", "admin"):
        _, other = await add_user_and_get_auth_header(
            test_session, f"{role}-{uuid4().hex}", role
        )
        response = await share(test_client, other, encode_uuid(workspace.id))
        assert (role, response.status_code) == (role, status.HTTP_403_FORBIDDEN)

    assert not await shared(test_session, workspace)


async def test_an_unknown_workspace_is_not_found(
    test_client: TestClient, test_session: TestSession
):
    _, header = await unshared_workspace(test_session)
    response = await share(test_client, header, encode_uuid(uuid4()))
    assert response.status_code == status.HTTP_404_NOT_FOUND
