"""What a snapshot may name, through the routes a client uses.

A snapshot names what was on somebody's screen: for a run, the code that ran;
for a question, the code the tutor is shown. That is not always a version the
file has. Text kept as a draft, and a write that was refused, are both what a
client was showing, and both are rebuilt by `reconstruct` -- so a snapshot
naming either is kept, and reads back as that text. A version nobody ever
sent, or another workspace's draft, is still refused.
"""

from uuid import UUID

from conftest import (
    TestClient,
    TestActivity,
    TestSession,
    TestStudent,
    TestStudentHeader,
    TestWorkspace,
)
from database.models.course_activity import CourseActivity
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import screen
from llms.tutor.contract import EditorView, ScreenFile, UserQuery
from llms.tutor.workspace import TutorView
from routes.__tests__.filesystems import tables as filesystem_tables
from routes.dependencies import authorize_workspace_access
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.minted import mint


class _Client:
    """One student's view of one workspace, through the transaction route."""

    def __init__(self, client: TestClient, header: tuple[str, str], workspace: UUID):
        self.client = client
        self.header = header
        self.at = f"/wsfs/workspaces/{workspace}"

    async def submit(self, **request: object) -> tuple[UUID, dict]:
        transaction = mint()
        body = {"transaction": str(transaction), **request}
        response = await self.client.post(
            f"{self.at}/transactions", json=body, headers=[self.header]
        )
        return transaction, response.json()

    async def create(self, name: str, text: str) -> tuple[UUID, UUID]:
        """The new entry, and its first versions: a create's transaction is
        all four of them."""
        entry = mint()
        transaction, answer = await self.submit(
            op="create",
            id=str(entry),
            type="file",
            name=name,
            content={"type": "text", "content": text},
        )
        assert answer["rejected"] is False, answer
        return entry, transaction

    async def write(self, entry: UUID, against: UUID, text: str, **more: object):
        return await self.submit(
            op="write",
            id=str(entry),
            content_version=str(against),
            content={"type": "text", "content": text},
            **more,
        )

    async def snapshot(self, entry: UUID, created_version: UUID, content: UUID) -> tuple[UUID, dict]:
        return await self.submit(
            op="snapshot",
            id=str(entry),
            entries=[
                {
                    "id": str(entry),
                    "name_version": str(created_version),
                    "parent_version": str(created_version),
                    "deleted_version": str(created_version),
                    "content_version": str(content),
                }
            ],
        )

    async def text_of(self, entry: UUID, content: UUID) -> str | None:
        response = await self.client.post(
            f"{self.at}/reconstruction",
            json={"entries": [{"id": str(entry), "content_version": str(content)}]},
            headers=[self.header],
        )
        body = response.json()["entries"][0]["content"]
        return body and body["content"]


def _view(workspace: UUID, user: UUID, snapshot: UUID | None) -> TutorView:
    """A question's view of the files, as `briefing.brief_tutor` builds one."""
    return TutorView(
        backend=get_backend(),
        workspace_id=workspace,
        user_id=user,
        workspace_snapshot_id=snapshot,
        authorize=authorize_workspace_access,
    )


async def _student_in(
    session: TestSession,
    client: TestClient,
    student: TestStudent,
    header: tuple[str, str],
    workspace: UUID,
) -> _Client:
    await filesystem_tables(session)  # who may open a workspace is asked of these
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace).create(session)
    return _Client(client, header, workspace)


async def test_a_snapshot_may_name_what_the_server_kept_but_did_not_apply(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    test_activity: TestActivity,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )

    entry, first_version = await me.create("main.py", "one")

    second_version, answer = await me.write(entry, first_version, "two")
    assert answer["rejected"] is False, answer
    refused_version, answer = await me.write(entry, first_version, "three, against a stale token")
    assert answer["rejected"] is True, answer
    draft, answer = await me.write(entry, second_version, "four, reached nobody", draft=True)
    assert answer.get("draft") is True, answer

    # Kept, and each reads back as the text that was on screen -- through
    # the route, and through what the tutor reads for a question asking with
    # that snapshot, which names the file on screen.
    for version, text in [
        (second_version, "two"),
        (refused_version, "three, against a stale token"),
        (draft, "four, reached nobody"),
    ]:
        snapshot, answer = await me.snapshot(entry, first_version, version)
        assert answer["rejected"] is False, (text, answer)
        assert await me.text_of(entry, version) == text
        query = UserQuery(
            message_id=mint(),
            text="why?",
            workspace_snapshot_id=snapshot,
            files_on_screen=[ScreenFile(entry=entry, path="main.py", editor=EditorView(kind="code"))],
        )
        view = _view(test_workspace.id, test_student.id, snapshot)
        description = await screen.describe_screen(view, query)
        assert "\n- main.py, 1 line" in description, description
        read_result = await view.read_file({"path": "main.py"})
        assert read_result["text"].splitlines()[1:] == [f"1\t{text}"], read_result

    # A version nobody sent is still a state that never existed.
    _, answer = await me.snapshot(entry, first_version, mint())
    assert answer["rejected"] is True
    assert "never issued" in answer["reason"]

    # Another workspace's draft (the same student's work in another
    # activity) is not this workspace's to name.
    other = await CourseActivity(name=f"elsewhere {mint()}", course_id=test_activity.course_id).create(test_session)
    elsewhere = await Workspace(name="default", user_id=test_student.id, activity_id=other.id).create(test_session)
    them = await _student_in(
        test_session, test_client, test_student, test_student_header, elsewhere.id
    )
    theirs, theirs_created = await them.create("main.py", "theirs")
    their_draft, answer = await them.write(theirs, theirs_created, "x", draft=True)
    assert answer.get("draft") is True, answer
    _, answer = await me.snapshot(entry, first_version, their_draft)
    assert answer["rejected"] is True


async def test_a_question_names_the_files_on_screen_and_what_their_editor_shows(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Named, with what the editor shows, and not written out: the tutor
    reads what it needs, as the files were when the question was asked."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first_version = await me.create("main.py", "def f():\n    return 1 / 0\n\nf()\n")
    other, other_created = await me.create("notes.md", "a secret only a read shows\n")
    snapshot, answer = await me.snapshot(entry, first_version, first_version)
    assert answer["rejected"] is False, answer

    query = UserQuery(
        message_id=mint(),
        text="why?",
        workspace_snapshot_id=snapshot,
        files_on_screen=[
            ScreenFile(
                entry=entry,
                path="src/main.py",
                editor=EditorView(kind="code", visible_region="lines 1-4 in view; cursor on line 2"),
            ),
            ScreenFile(entry=other, path="notes.md", editor=EditorView(kind="code")),
        ],
    )
    description = await screen.describe_screen(_view(test_workspace.id, test_student.id, snapshot), query)
    # notes.md is not in the snapshot, so it is named without its size.
    on_screen = description.splitlines()
    on_screen = on_screen[on_screen.index(next(line for line in on_screen if line.startswith("On their screen"))) + 1 :]
    assert on_screen == [
        "- src/main.py, 4 lines -- lines 1-4 in view; cursor on line 2",
        "- notes.md",
    ], description
    assert "return 1 / 0" not in description and "secret" not in description
