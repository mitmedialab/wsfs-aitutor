"""What a snapshot may name, through the routes a client uses.

A snapshot names what was on somebody's screen: for a run, the code that ran;
for a question, the code the tutor is shown. That is not always a version the
file has. Text kept as a draft, and a write that was refused, are both what a
client was showing, and both are rebuilt by `reconstruct` -- so a snapshot
naming either is kept, and reads back as that text.

A SNAPSHOT MAY ARRIVE BEFORE THE SAVE IT NAMES. It is kept as it names things,
and reads back as that save's text once the save is here, whatever became of
the save. Until then, and for good if the save never comes or was another
workspace's, that file's text is said not to have arrived: never another
version's.

What is stored is the workspace's position, and the files that were on screen
otherwise than the server held them. What reads back is what was named, however
the workspace has changed since.
"""

import json
from uuid import UUID

import pytest
from sqlmodel import col, select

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
from wsfs import records
from wsfs.backend import get_backend
from wsfs.minted import mint
from wsfs.tree import Node

from .stand_in_host import StandInHost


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
            f"{self.at}/transactions",
            content=json.dumps(body),  # escaped, as a browser writes it
            headers=[self.header, ("Content-Type", "application/json")],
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

    async def snapshot_of(self, named: dict[UUID, dict]) -> UUID:
        """A snapshot naming `named`: each file's four versions, by entry."""
        entries = [{"id": str(entry), **versions} for entry, versions in named.items()]
        snapshot, answer = await self.submit(op="snapshot", id=str(next(iter(named))), entries=entries)
        assert answer["rejected"] is False, answer
        return snapshot

    async def named_in(self, snapshot: UUID) -> dict[UUID, dict]:
        """What the snapshot reads back as, in the shape `snapshot_of` takes."""
        response = await self.client.get(f"{self.at}/snapshots/{snapshot}", headers=[self.header])
        return {UUID(one.pop("entry")): one for one in response.json()["entries"]}

    async def _now(self, entry: UUID, content: UUID) -> UUID:
        """A snapshot taken now, for reading what is here by now: the route
        reads as of a snapshot, and its taker's own kept text only to them.
        What it names is not read by the route, only when it was taken."""
        snapshot, answer = await self.snapshot(entry, content, content)
        assert answer["rejected"] is False, answer
        return snapshot

    async def _reconstructed(self, entry: UUID, content: UUID, snapshot: UUID | None) -> dict:
        response = await self.client.post(
            f"{self.at}/reconstruction",
            json={
                "snapshot": str(snapshot or await self._now(entry, content)),
                "entries": [{"id": str(entry), "content_version": str(content)}],
            },
            headers=[self.header],
        )
        return response.json()["entries"][0]

    async def unresolved(self, entry: UUID, content: UUID, snapshot: UUID | None = None) -> list[str]:
        return (await self._reconstructed(entry, content, snapshot))["unresolved_versions"]

    async def text_of(self, entry: UUID, content: UUID, snapshot: UUID | None = None) -> str | None:
        """The text of `content`, as of `snapshot`, or of now without one."""
        body = (await self._reconstructed(entry, content, snapshot))["content"]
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
        assert await me.text_of(entry, version, snapshot) == text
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

    # Another workspace's versions (the same student's work in another
    # activity) are nothing that this workspace reads, by any name.
    other = await CourseActivity(name=f"elsewhere {mint()}", course_id=test_activity.course_id).create(test_session)
    elsewhere = await Workspace(name="default", user_id=test_student.id, activity_id=other.id).create(test_session)
    them = await _student_in(
        test_session, test_client, test_student, test_student_header, elsewhere.id
    )
    theirs, theirs_created = await them.create("main.py", "theirs")
    their_draft, answer = await them.write(theirs, theirs_created, "x", draft=True)
    assert answer.get("draft") is True, answer
    for elsewhere_version in (their_draft, theirs_created):
        snapshot, answer = await me.snapshot(entry, first_version, elsewhere_version)
        assert answer["rejected"] is False, answer
        assert await me.text_of(entry, elsewhere_version, snapshot) is None
        assert await me.unresolved(entry, elsewhere_version, snapshot) == ["content_version"]
        read_result = await _view(test_workspace.id, test_student.id, snapshot).read_file({"path": "main.py"})
        assert read_result["ok"] is False and "has not reached the server" in read_result["text"], read_result
    # Nor is a file of theirs one that a snapshot here may be about.
    _, answer = await me.snapshot(theirs, theirs_created, theirs_created)
    assert answer["rejected"] is True


def _save(entry: UUID, document: UUID, since: UUID, text: str) -> dict[str, str]:
    named = {"op": "save", "id": str(entry), "document": str(document), "content_version": str(since)}
    return {**named, "content": text, "update": "AAA=", "transaction": str(mint())}


@pytest.mark.parametrize("becomes", ["what the file says", "kept beside the file", "refused", "nothing: it never comes"])
async def test_a_snapshot_names_what_was_on_screen_before_that_save_arrives(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    documents_host: StandInHost,
    becomes: str,
):
    """The page queues both at once, and the snapshot may be answered first, or
    alone. It is never of the version before."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    documents_host.acts = False  # these saves are texts alone
    entry, first = await me.create("main.py", "one\n")
    _ = await test_client.post(f"{me.at}/documents/{entry}", headers=[test_student_header])
    on_screen = "one\non screen é🙂\n"
    save = _save(entry, first, first, on_screen)
    if becomes == "kept beside the file":
        _, answer = await me.submit(**_save(entry, first, first, "one\na classmate's\n"))
        assert answer["rejected"] is False
    elif becomes == "refused":
        save["document"] = str(mint())
    version = UUID(save["transaction"])

    snapshot, answer = await me.snapshot(entry, first, version)
    assert answer["rejected"] is False, answer
    assert (await me.named_in(snapshot))[entry]["content_version"] == str(version)
    assert await me.text_of(entry, version, snapshot) is None
    assert await me.unresolved(entry, version, snapshot) == ["content_version"]
    view = _view(test_workspace.id, test_student.id, snapshot)
    listing, read_result = await view.list_files({}), await view.read_file({"path": "main.py"})
    assert "main.py  (its text has not reached the server yet)" in listing["text"], listing
    assert read_result["ok"] is False and "has not reached the server" in read_result["text"], read_result
    assert "one" not in read_result["text"], "never another version"
    # A run of what was on screen is kept with it.
    ran, answer = await me.submit(op="execute", id=str(entry), snapshot=str(snapshot), outputs=[], ok=True)
    assert answer["rejected"] is False, answer

    if becomes == "nothing: it never comes":
        return
    _, answer = await me.submit(**save)
    expected = {
        "what the file says": (False, None),
        "kept beside the file": (False, True),
        "refused": (True, None),
    }[becomes]
    assert (answer["rejected"], answer.get("draft") or None) == expected, answer
    assert await me.text_of(entry, version, snapshot) == on_screen
    assert await me.unresolved(entry, version, snapshot) == []
    read_result = await _view(test_workspace.id, test_student.id, snapshot).read_file({"path": "main.py"})
    assert read_result["text"].splitlines()[1:] == ["1\tone", "2\ton screen é🙂"], read_result
    assert (await me.named_in(snapshot))[entry]["content_version"] == str(version)


async def test_a_snapshot_is_kept_of_the_files_that_are_here(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """One that it names may never have been made (its create was refused), or
    be gone with a backup. The rest was on screen all the same."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, first = await me.create("main.py", "one\n")
    other, others = await me.create("other.py", "two\n")
    never_made, its_version = mint(), mint()
    four = ("name_version", "parent_version", "deleted_version", "content_version")
    named = {
        entry: dict.fromkeys(four, str(first)),
        never_made: dict.fromkeys(four, str(its_version)),
        other: dict.fromkeys(four, str(others)),
    }
    for first_named in (entry, never_made):  # whichever it is sent under
        entries = [{"id": str(one), **versions} for one, versions in named.items()]
        snapshot, answer = await me.submit(op="snapshot", id=str(first_named), entries=entries)
        assert answer["rejected"] is False, answer
        assert await me.named_in(snapshot) == {entry: named[entry], other: named[other]}
    _, answer = await me.submit(op="snapshot", id=str(never_made), entries=[{"id": str(never_made), **named[never_made]}])
    assert answer["rejected"] is True


async def test_a_snapshot_is_not_refused_with_a_file_whose_create_was(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """In one outbox. It goes by its own transaction, or by a file's (older pages)."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, first = await me.create("main.py", "one\n")
    refused, its_create = mint(), mint()
    four = ("name_version", "parent_version", "deleted_version", "content_version")
    create = {"op": "create", "transaction": str(its_create), "id": str(refused), "type": "file", "name": "", "content": {"type": "text", "content": "x"}}
    entries = [{"id": str(refused), **dict.fromkeys(four, str(its_create))}, {"id": str(entry), **dict.fromkeys(four, str(first))}]
    snapshots = [
        {"op": "snapshot", "transaction": str(own := mint()), "id": str(own), "entries": entries},
        {"op": "snapshot", "transaction": str(mint()), "id": str(refused), "entries": entries},
    ]
    response = await test_client.post(f"{me.at}/initialize", headers=[me.header], json={"outbox": [create, *snapshots]})
    assert response.status_code == 200, response.text
    reply = response.json()
    assert [one["transaction"] for one in reply["rejected_transactions"]] == [str(its_create)], reply
    assert reply["applied_transactions"] == [one["transaction"] for one in snapshots]
    for one in snapshots:
        assert [*await me.named_in(UUID(one["transaction"]))] == [entry]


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


async def _tree(session: TestSession, workspace: UUID) -> list[Node]:
    return sorted(await get_backend().schema.tree.nodes(session, workspace), key=lambda node: node.id)


def _on_screen(nodes: list[Node]) -> dict[UUID, dict]:
    """What a client that is up to date names: every file that is there."""
    return {
        node.id: {
            "name_version": str(node.name_version),
            "parent_version": str(node.parent_version),
            "deleted_version": str(node.deleted_version),
            "content_version": str(node.content_version),
        }
        for node in nodes
        if not node.is_folder and not node.deleted
    }


async def _differences(session: TestSession, snapshot: UUID) -> set[UUID]:
    of_it = col(wsfs.SnapshotDifference.snapshot_id) == snapshot
    return set((await session.exec(select(wsfs.SnapshotDifference.entry_id).where(of_it))).all())


async def test_a_screen_that_is_up_to_date_is_one_row_and_reads_back_whatever_changes_later(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    folder = mint()
    folder_made, answer = await me.submit(op="create", id=str(folder), type="folder", name="src", content=None)
    assert answer["rejected"] is False, answer
    main, main_made = await me.create("main.py", "one")
    notes, notes_made = await me.create("notes.md", "notes")
    gone, gone_made = await me.create("gone.py", "x")

    async def change(**request: object) -> UUID:
        transaction, answer = await me.submit(**request)
        assert answer["rejected"] is False, answer
        return transaction

    async def delete(entry: UUID, made: UUID, **later: str) -> UUID:
        seen = {name: str(made) for name in ("name_version", "parent_version", "deleted_version", "content_version")}
        return await change(op="delete", id=str(entry), seen_versions={**seen, **later})

    await change(op="reparent", id=str(main), parent=str(folder), parent_version=str(main_made))
    second, _ = await me.write(main, main_made, "two")
    await delete(gone, gone_made)

    before = await _tree(test_session, test_workspace.id)
    named = _on_screen(before)
    assert set(named) == {main, notes}
    snapshot = await me.snapshot_of(named)
    assert await _differences(test_session, snapshot) == set()
    assert await me.named_in(snapshot) == named

    # Everything a workspace can have happen to it.
    await me.write(main, second, "three")
    await change(op="rename", id=str(folder), name="lib", name_version=str(folder_made))
    renamed = await change(op="rename", id=str(notes), name="old.md", name_version=str(notes_made))
    await delete(notes, notes_made, name_version=str(renamed))
    await me.create("later.py", "later")

    assert await me.named_in(snapshot) == named
    past = await records.workspace_at(test_session, get_backend().schema.tree, test_workspace.id, snapshot)
    assert past is not None
    assert sorted(past.nodes, key=lambda node: node.id) == before
    # And the tutor, asked about it, finds the files where they were.
    view = _view(test_workspace.id, test_student.id, snapshot)
    assert set((await view.student_files()).files) == {"src/main.py", "notes.md"}
    read = await view.read_file({"path": "src/main.py"})
    assert read["text"].splitlines()[1:] == ["1\ttwo"], read


async def test_a_file_on_screen_otherwise_than_the_server_has_it_is_a_row_of_its_own(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    same, _ = await me.create("same.py", "same")
    typing, typing_made = await me.create("typing.py", "sent")
    behind, behind_made = await me.create("behind.py", "old")
    unseen, _ = await me.create("unseen.py", "made in another tab")
    renamed, renamed_made = await me.create("before.py", "x")

    draft, answer = await me.write(typing, typing_made, "not sent", draft=True)
    assert answer.get("draft") is True, answer
    await me.write(behind, behind_made, "new")
    await me.submit(op="rename", id=str(renamed), name="after.py", name_version=str(renamed_made))

    named = _on_screen(await _tree(test_session, test_workspace.id))
    named[typing]["content_version"] = str(draft)
    named[behind]["content_version"] = str(behind_made)
    named[renamed]["name_version"] = str(renamed_made)
    del named[unseen]
    snapshot = await me.snapshot_of(named)

    assert await _differences(test_session, snapshot) == {typing, behind, unseen, renamed}
    assert await me.named_in(snapshot) == named
    view = _view(test_workspace.id, test_student.id, snapshot)
    texts = {}
    for path in (await view.student_files()).files:
        texts[path] = (await view.read_file({"path": path}))["text"].splitlines()[1]
    assert texts == {
        "same.py": "1\tsame",
        "typing.py": "1\tnot sent",
        "behind.py": "1\told",
        "before.py": "1\tx",
    }
