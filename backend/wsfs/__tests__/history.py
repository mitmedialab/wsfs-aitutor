"""A file's history, through the route its dialog reads.

Each version the workspace accepted says who saved it, as the app shows a
person (`PEOPLE` in `routes/watched.py`): by email, and a guest as "a guest".
A draft or a refusal is always the reader's own, and names nobody. Somebody
let in by a guest link is told nobody's name, as they are not told the
owner's email when they open the work.
"""

from uuid import uuid4

from conftest import TestActivity, TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock, WorkspaceConfig
from database.models.user import User
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.auth import create_access_token
from wsfs import models as wsfs
from wsfs.main import place

from .records import _student_in  # pyright: ignore[reportPrivateUsage]


async def test_each_saved_version_says_who_saved_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(
        test_session, WorkspaceSubscription, ActivityRoleAccessBlock, ActivityUserAccessBlock, *wsfs.TABLES
    )
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    partner = await User(email=f"history-partner-{uuid4().hex}@example.edu").create(test_session)
    guest = await User(email=f"guest-{uuid4().hex}@guest.invalid", guest=True).create(test_session)

    entry, created_version = await me.create("main.py", "one")
    await place(workspace=test_workspace.id, files={"main.py": "two"}, user=partner.id, warm=False)
    await place(workspace=test_workspace.id, files={"main.py": "three"}, user=guest.id, warm=False)
    refused_version, answer = await me.write(entry, created_version, "four, against a stale token")
    assert answer["rejected"] is True, answer

    response = await test_client.get(f"{me.at}/entries/{entry}/history", headers=[test_student_header])
    assert response.status_code == 200, response.text
    versions = response.json()["versions"]
    assert (versions[0]["transaction"], versions[-1]["transaction"]) == (str(refused_version), str(created_version))
    assert [(one["standing"], one["saved_by"]) for one in versions] == [
        ("refused", None),
        ("applied", "a guest"),
        ("applied", partner.email),
        ("applied", test_student.email),
    ]


async def test_somebody_in_by_a_guest_link_is_told_nobodys_name(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    test_activity: TestActivity,
):
    await create_tables_for_models(
        test_session, WorkspaceSubscription, ActivityRoleAccessBlock, ActivityUserAccessBlock, *wsfs.TABLES
    )
    test_activity.workspace_config = WorkspaceConfig(guest_links=True)
    test_session.add(test_activity)
    await test_session.commit()
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    guest = await User(email=f"guest-{uuid4().hex}@guest.invalid", guest=True).create(test_session)
    await WorkspaceSubscription(user_id=guest.id, workspace_id=test_workspace.id, by_guest_link=True).create(test_session)
    entry, _ = await me.create("main.py", "one")
    await place(workspace=test_workspace.id, files={"main.py": "two"}, user=guest.id, warm=False)

    guest_header = ("Authorization", f"Bearer {create_access_token(guest.id)}")
    response = await test_client.get(f"{me.at}/entries/{entry}/history", headers=[guest_header])
    assert response.status_code == 200, response.text
    assert [(one["standing"], one["saved_by"]) for one in response.json()["versions"]] == [
        ("applied", None),
        ("applied", None),
    ]

    mine = await test_client.get(f"{me.at}/entries/{entry}/history", headers=[test_student_header])
    assert [one["saved_by"] for one in mine.json()["versions"]] == ["a guest", test_student.email]
