"""A file's history, through the route its dialog reads.

Each version the workspace accepted says who saved it, as the app shows a
person (`PEOPLE` in `routes/watched.py`): by email, and a guest as "a guest".
A draft or a refusal is always the reader's own, and names nobody. Somebody
let in by a guest link is told nobody's name, as they are not told the
owner's email when they open the work.

Its pages join: each asks for what came before the oldest the last one
showed, and nothing is shown twice or skipped.
"""

from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, text

from conftest import TestActivity, TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock, WorkspaceConfig
from database.models.user import User
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from routes.auth import create_access_token
from wsfs import models as wsfs
from wsfs.blobs import digest_of
from wsfs.main import place

from .records import _Client, _student_in  # pyright: ignore[reportPrivateUsage]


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


async def _write_a_mixed_history(me: _Client) -> tuple[UUID, list[tuple[str, str, str]]]:
    """A file with every kind of version, interleaved, and what its history
    should say, newest first: accepted text and accepted bytes, which two logs
    keep, among a refused write and a draft, which two other tables do."""
    entry, latest = await me.create("main.py", "one")
    created = latest
    expected = [(str(created), "applied", "text")]
    for number in range(4):
        latest, answer = await me.write(entry, latest, f"text {number}")
        assert answer["rejected"] is False, answer
        expected.append((str(latest), "applied", "text"))

        refused, answer = await me.write(entry, created, f"stale {number}")
        assert answer["rejected"] is True, answer
        expected.append((str(refused), "refused", "text"))

        picture = f"bytes {number}".encode()
        digest = digest_of(picture)
        stored = await me.client.put(f"{me.at}/blobs/{digest}", content=picture, headers=[me.header])
        assert stored.is_success, stored.text
        latest, answer = await me.submit(
            op="write",
            id=str(entry),
            content_version=str(latest),
            content={"type": "binary", "hash": digest, "mime": "image/png", "size": len(picture)},
        )
        assert answer["rejected"] is False, answer
        expected.append((str(latest), "applied", "binary"))

        draft, answer = await me.write(entry, latest, f"draft {number}", draft=True)
        assert answer.get("draft") is True, answer
        expected.append((str(draft), "draft", "text"))
    return entry, expected[::-1]


@pytest.mark.parametrize("page_size", [1, 2, 3, 5, 100])
async def test_pages_join_whatever_kinds_of_version_they_hold(
    page_size: int,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, expected = await _write_a_mixed_history(me)

    shown: list[tuple[str, str, str]] = []
    before: dict[str, str] = {}
    while True:
        response = await test_client.get(
            f"{me.at}/entries/{entry}/history",
            params={"limit": page_size, **before},
            headers=[test_student_header],
        )
        assert response.status_code == 200, response.text
        page = response.json()
        shown += [(one["transaction"], one["standing"], one["kind"]) for one in page["versions"]]
        assert page["more"] == (len(shown) < len(expected))
        if not page["more"]:
            break
        # The cursor the history dialog sends (`History.svelte`).
        before = {"before": page["versions"][-1]["at"]["accepted_at"]}
    assert shown == expected


async def test_a_page_is_read_from_the_files_own_index_already_in_order(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """However long the file's history, and however much was saved since by
    everybody else: ordered by anything the `(entry_id, position)` index does
    not hold, a page reads every version of the file, or walks an index of
    everybody's saves until it has met enough of this file's."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, _ = await _write_a_mixed_history(me)

    reads: list[tuple[str, tuple[object, ...]]] = []

    def note(conn, cursor, statement, parameters, *rest):
        if "FROM wsfs_text_content" in statement or "FROM wsfs_blob_content" in statement:
            reads.append((statement, parameters))

    event.listen(db.engine.sync_engine, "before_cursor_execute", note)
    try:
        response = await test_client.get(
            f"{me.at}/entries/{entry}/history", params={"limit": 2}, headers=[test_student_header]
        )
    finally:
        event.remove(db.engine.sync_engine, "before_cursor_execute", note)
    assert response.status_code == 200, response.text
    assert len(reads) == 2, reads

    async with db.engine.connect() as connection:
        # Off, so that a few rows are planned as many would be, and a sort is
        # chosen only when no index gives the order asked for.
        await connection.execute(text("SET LOCAL enable_seqscan = off"))
        await connection.execute(text("SET LOCAL enable_sort = off"))
        for statement, parameters in reads:
            rows = await connection.exec_driver_sql(f"EXPLAIN {statement}", parameters)
            plan = "\n".join(row[0] for row in rows)
            assert "_entry_position" in plan and "Sort" not in plan, plan
        await connection.rollback()
