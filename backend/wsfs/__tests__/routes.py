"""The file system's routes, as the app includes them.

A module-level router now, reaching the backend through a dependency and the
app's own `authorize_workspace_access`: these check that a route still answers
through the real app, behind that authorization, and that importing the
routers builds nothing.
"""

import os
import pathlib
import subprocess
import sys
from uuid import uuid4

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs

BACKEND = pathlib.Path(__file__).resolve().parents[2]


async def subscribed(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> str:
    """The workspace's URL prefix, with the student allowed into it."""
    await create_tables_for_models(session, WorkspaceSubscription, *wsfs.TABLES)
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace.id).create(session)
    return f"/wsfs/workspaces/{workspace.id}"


async def test_content_of_an_entry_nobody_made(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await subscribed(test_session, test_student, test_workspace)
    response = await test_client.get(
        f"{at}/entries/{uuid4()}/content", headers=[test_student_header]
    )
    assert response.status_code == 404, response.text
    assert "no such entry" in response.text


async def test_the_document_of_an_entry_nobody_made(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await subscribed(test_session, test_student, test_workspace)
    response = await test_client.post(f"{at}/documents/{uuid4()}", json={}, headers=[test_student_header])
    assert response.status_code == 404, response.text
    assert "no such file of text in this workspace" in response.text


async def test_a_stranger_is_kept_out(
    test_session: TestSession,
    test_client: TestClient,
    test_workspace: TestWorkspace,
    test_admin_header: tuple[str, str],
):
    """Not subscribed to the workspace: refused by `authorize_workspace_access`."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    response = await test_client.get(
        f"/wsfs/workspaces/{test_workspace.id}/entries/{uuid4()}/history", headers=[test_admin_header]
    )
    assert response.status_code in (401, 403, 404), response.text


def test_importing_the_routers_builds_nothing():
    """In a fresh interpreter, since this one has likely served a request:
    the app and both routers import without building the backend or the tutor."""
    import_check = subprocess.run(
        [
            sys.executable,
            "-c",
            "import main, wsfs.backend as b, llms.tutor.routes as t;"
            " assert not b.is_built(), 'backend built at import';"
            " assert t.get_generations.cache_info().currsize == 0, 'tutor built at import'",
        ],
        cwd=BACKEND,
        env={**os.environ, "ENVIRONMENT": "test"},
        capture_output=True,
        text=True,
    )
    assert import_check.returncode == 0, import_check.stderr
