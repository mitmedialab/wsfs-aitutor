"""The call routes: whether calls are on, and who may have a token for one.

The key and secret here are made up for the test. Nothing is sent to Zoom.
"""

from __future__ import annotations

import uuid

import pytest
from fastapi import status
from jose import jwt

from conftest import (
    TestAdmin,
    TestAdminHeader,
    TestClient,
    TestSession,
    TestStudent,
    TestStudentHeader,
    TestWorkspace,
)
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from utils.base58 import encode_uuid

KEY = "test-sdk-key"
SECRET = "test-sdk-secret-not-a-real-one"


@pytest.fixture
def configured(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("ZOOM_VIDEO_SDK_KEY", KEY)
    monkeypatch.setenv("ZOOM_VIDEO_SDK_SECRET", SECRET)


@pytest.fixture
def unconfigured(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("ZOOM_VIDEO_SDK_KEY", raising=False)
    monkeypatch.delenv("ZOOM_VIDEO_SDK_SECRET", raising=False)


async def _subscribe(session: TestSession, user_id: uuid.UUID, workspace: TestWorkspace) -> None:
    # Who may open the activity is read on the way in, blocks included.
    await create_tables_for_models(session, WorkspaceSubscription, ActivityRoleAccessBlock, ActivityUserAccessBlock)
    await WorkspaceSubscription(user_id=user_id, workspace_id=workspace.id).create(session)


def _url(workspace: TestWorkspace | str) -> str:
    id = workspace if isinstance(workspace, str) else encode_uuid(workspace.id)
    return f"/call/token?workspace={id}"


async def test_calls_are_available_only_with_both_credentials(
    test_client: TestClient, monkeypatch: pytest.MonkeyPatch, unconfigured: None
):
    async def available() -> bool:
        response = await test_client.get("/call/available")
        assert response.status_code == status.HTTP_200_OK
        return response.json()["available"]

    assert await available() is False
    monkeypatch.setenv("ZOOM_VIDEO_SDK_KEY", KEY)
    assert await available() is False
    monkeypatch.setenv("ZOOM_VIDEO_SDK_SECRET", SECRET)
    assert await available() is True
    monkeypatch.setenv("ZOOM_VIDEO_SDK_KEY", "")
    assert await available() is False


async def test_without_credentials_there_is_no_token(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    unconfigured: None,
):
    await _subscribe(test_session, test_student.id, test_workspace)
    await test_workspace.share(test_session)
    response = await test_client.get(_url(test_workspace), headers=[test_student_header])
    assert response.status_code == status.HTTP_404_NOT_FOUND
    assert "ZOOM_VIDEO_SDK_KEY" in response.json()["detail"]


async def test_the_owner_hosts_their_shared_workspace_call(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    configured: None,
):
    await _subscribe(test_session, test_student.id, test_workspace)
    student_headers = [test_student_header]

    # Not shared yet: there is nobody to call.
    unshared_response = await test_client.get(_url(test_workspace), headers=student_headers)
    assert unshared_response.status_code == status.HTTP_403_FORBIDDEN
    assert "shared" in unshared_response.json()["detail"]

    await test_workspace.share(test_session)
    response = await test_client.get(_url(test_workspace), headers=student_headers)
    assert response.status_code == status.HTTP_200_OK, response.text
    body = response.json()
    topic = encode_uuid(test_workspace.id)
    assert body["topic"] == topic
    assert body["host"] is True

    assert jwt.get_unverified_header(body["signature"]) == {"alg": "HS256", "typ": "JWT"}
    claims = jwt.decode(body["signature"], SECRET, algorithms=["HS256"])
    assert set(claims) == {"app_key", "tpc", "role_type", "version", "iat", "exp"}
    assert claims["app_key"] == KEY
    assert claims["tpc"] == topic
    assert claims["role_type"] == 1
    assert claims["version"] == 1
    # Zoom accepts from 30 minutes to 48 hours.
    assert 30 * 60 <= claims["exp"] - claims["iat"] <= 48 * 60 * 60

    # Signed with the secret, so nothing else verifies it.
    with pytest.raises(Exception):
        jwt.decode(body["signature"], "some-other-secret", algorithms=["HS256"])


async def test_a_visitor_joins_as_a_participant_and_a_stranger_not_at_all(
    test_session: TestSession,
    test_client: TestClient,
    test_admin: TestAdmin,
    test_admin_header: TestAdminHeader,
    test_student: TestStudent,
    test_workspace: TestWorkspace,
    configured: None,
):
    # As every workspace is: its owner subscribed to it since it was made.
    await _subscribe(test_session, test_student.id, test_workspace)
    await test_workspace.share(test_session)
    admin_headers = [test_admin_header]

    # Not subscribed: no, even to somebody who could subscribe.
    stranger = await test_client.get(_url(test_workspace), headers=admin_headers)
    assert stranger.status_code == status.HTTP_403_FORBIDDEN

    await _subscribe(test_session, test_admin.id, test_workspace)
    response = await test_client.get(_url(test_workspace), headers=admin_headers)
    assert response.status_code == status.HTTP_200_OK, response.text
    body = response.json()
    assert body["host"] is False
    claims = jwt.decode(body["signature"], SECRET, algorithms=["HS256"])
    assert claims["role_type"] == 0
    # The same session the owner's token opens.
    assert claims["tpc"] == encode_uuid(test_workspace.id)


async def test_no_token_for_a_workspace_that_is_not_there(
    test_session: TestSession,
    test_client: TestClient,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    configured: None,
):
    await create_tables_for_models(test_session, WorkspaceSubscription)
    student_headers = [test_student_header]
    for workspace in (encode_uuid(uuid.uuid4()), "not-an-id", "0OIl"):
        response = await test_client.get(_url(workspace), headers=student_headers)
        assert response.status_code == status.HTTP_403_FORBIDDEN, workspace
    assert (await test_client.get(_url(test_workspace))).status_code in (401, 403)
