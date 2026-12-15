"""Who may make a workspace's files read-only for others.

Who may join a shared one is in `routes/__tests__/roles.py`
(`test_who_may_join_a_shared_workspace`).
"""

from conftest import TestClient, TestSession, TestStudentHeader, TestWorkspace
from database.models.user import User
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.fixture import add_user_and_get_auth_header
from utils.base58 import encode_uuid

from fastapi import status
from uuid import uuid4


async def stranger(session: TestSession):
    """Somebody signed in who has nothing to do with the workspace."""
    await create_tables_for_models(session, User, WorkspaceSubscription)
    _, header = await add_user_and_get_auth_header(
        session, f"stranger-{uuid4().hex[:8]}@example.edu"
    )
    return header


async def test_the_owner_may_make_their_files_read_only_for_others(
    test_client: TestClient,
    test_session: TestSession,
    test_workspace: TestWorkspace,
    test_student_header: TestStudentHeader,
):
    key, value = test_student_header

    response = await test_client.post(
        "/workspace/set-readonly",
        headers={key: value},
        json={"workspace_id": encode_uuid(test_workspace.id), "readonly": True},
    )

    assert response.status_code == status.HTTP_200_OK
    await test_session.refresh(test_workspace)
    assert test_workspace.force_readonly_for_others is True


async def test_nobody_but_the_owner_may_make_a_workspace_read_only(
    test_client: TestClient,
    test_session: TestSession,
    test_workspace: TestWorkspace,
):
    response = await test_client.post(
        "/workspace/set-readonly",
        headers=await stranger(test_session),
        json={"workspace_id": encode_uuid(test_workspace.id), "readonly": True},
    )

    assert response.status_code == status.HTTP_403_FORBIDDEN
    await test_session.refresh(test_workspace)
    assert not test_workspace.force_readonly_for_others
