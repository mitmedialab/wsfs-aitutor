"""A create's text is stored once, however many files are created with it.

A starter file placed in every student's workspace is a create of the same
text in each. The version row of each create names that text by digest
(`TextContent.seed`) and holds an empty delta; the text itself is one row of
`SharedText`. Nothing a client sees changes: versions, history, restores and
clones read the same text as when every create held its own copy.
"""

from __future__ import annotations

import random
from uuid import UUID, uuid4

from sqlalchemy import text as sql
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
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs.main import clone, place
from wsfs.text import digest_of

from .records import _student_in  # pyright: ignore[reportPrivateUsage]


def _starter() -> str:
    """About eleven kilobytes of source that compresses like source does:
    not a run of one repeated line, which Postgres would shrink to nothing."""
    words = random.Random(7)
    letters = "abcdefghijklmnopqrstuvwxyz"
    lines = "".join(
        f"def {words.choice(['scale', 'shift', 'count', 'merge', 'split', 'parse'])}_{i}"
        f"({', '.join(words.choice(['values', 'rows', 'limit', 'name', 'key']) + str(words.randrange(99)) for _ in range(3))}):\n"
        f"    # {' '.join(''.join(words.choice(letters) for _ in range(words.randrange(3, 9))) for _ in range(8))}\n"
        f"    return {words.randrange(10**6)} * {words.randrange(10**6)}\n\n\n"
        for i in range(90)
    )
    return f"# {uuid4()}\n{lines}"  # this test's own, in a database every test shares


async def _rows(session: TestSession, entry: UUID) -> list[wsfs.TextContent]:
    session.expire_all()
    return list(
        (
            await session.exec(
                select(wsfs.TextContent)
                .where(col(wsfs.TextContent.entry_id) == entry)
                .order_by(col(wsfs.TextContent.position))
            )
        ).all()
    )


async def _cached(session: TestSession, entry: UUID) -> wsfs.TextContentCache | None:
    session.expire_all()
    return (
        await session.exec(
            select(wsfs.TextContentCache).where(col(wsfs.TextContentCache.entry_id) == entry)
        )
    ).first()


async def _workspaces(session: TestSession, event: TestActivity, count: int) -> list[Workspace]:
    workspaces: list[Workspace] = []
    for _ in range(count):
        owner = await User(email=f"shared-text-{uuid4().hex}@example.edu").create(session)
        workspaces.append(
            await Workspace(name="default", user_id=owner.id, activity_id=event.id).create(session)
        )
    return workspaces


WORKSPACES = 50


async def test_workspaces_given_the_same_starter_text_store_it_once(
    test_session: TestSession, test_activity: TestActivity
):
    """And no text cache row either, until a student writes to the file.

    Prints what the text costs, for the record: rows, the bytes of each
    value as text (`logical`), and as Postgres stores it (`stored`, after
    its own compression). Before this change each workspace stored the text
    twice -- in its create's delta and in its cache row.
    """
    await create_tables_for_models(test_session, User, Workspace, *wsfs.TABLES)
    starter = _starter()
    spaces = await _workspaces(test_session, test_activity, WORKSPACES)
    entries: list[UUID] = []
    for space in spaces:
        assert space.user_id is not None
        placement = await place(
            workspace=space.id, files={"pset/main.py": starter}, user=space.user_id
        )
        entries.extend(file.entry for file in placement.entries if file.type is wsfs.Type.FILE)
    assert len(entries) == WORKSPACES

    digest = digest_of(starter)
    for entry in entries:
        [create_row] = await _rows(test_session, entry)
        assert (create_row.seed, create_row.delta, create_row.size) == (digest, [], len(starter.encode()))
        assert await _cached(test_session, entry) is None

    ids = [str(entry) for entry in entries]
    counting_versions = sql(
        "SELECT count(*), sum(octet_length(delta::text) + coalesce(octet_length(seed), 0)),"
        " sum(pg_column_size(delta) + coalesce(pg_column_size(seed), 0))"
        " FROM wsfs_text_content WHERE entry_id::text = ANY(:ids)"
    ).bindparams(ids=ids)
    versions = (await test_session.exec(counting_versions)).one()  # pyright: ignore[reportCallIssue, reportArgumentType]
    counting_texts = sql(
        "SELECT count(*), sum(octet_length(content)), sum(pg_column_size(content))"
        " FROM wsfs_texts WHERE digest = :digest"
    ).bindparams(digest=digest)
    texts = (await test_session.exec(counting_texts)).one()  # pyright: ignore[reportCallIssue, reportArgumentType]
    assert texts[0] == 1
    assert versions[2] < len(starter.encode()), "fifty version rows together hold less than one copy"
    print(
        f"\n{WORKSPACES} workspaces given one {len(starter.encode())}-byte starter file:"
        f"\n  wsfs_text_content rows={versions[0]} logical={versions[1]} stored={versions[2]}"
        f"\n  wsfs_texts        rows={texts[0]} logical={texts[1]} stored={texts[2]}"
        f"\n  wsfs_text_cache   rows=0"
    )


async def test_a_students_first_edit_after_a_seeded_create_reads_and_diffs_correctly(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    starter = _starter()
    edited_text = starter.replace("def ", "async def ", 1)

    entry, first_version = await me.create("main.py", starter)
    [row] = await _rows(test_session, entry)
    assert (row.seed, row.delta) == (digest_of(starter), [])

    second_version, answer = await me.write(entry, first_version, edited_text)
    assert answer["rejected"] is False, answer

    _, write = await _rows(test_session, entry)
    assert write.seed is None
    assert {"insert": "async "} in write.delta, "the edit is diffed against the starter text"
    assert sum(len(op.get("insert", "")) for op in write.delta) == len("async ")
    cache_row = await _cached(test_session, entry)
    assert cache_row is not None and (cache_row.content_id, cache_row.content) == (second_version, edited_text)

    assert await me.text_of(entry, first_version) == starter
    assert await me.text_of(entry, second_version) == edited_text
    newest = await test_client.get(f"{me.at}/entries/{entry}/content", headers=[test_student_header])
    assert newest.json()["content"] == edited_text


async def test_history_and_restore_of_the_first_version_still_return_the_starter_text(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    starter = _starter()
    entry, first_version = await me.create("main.py", starter)
    first, _ = await me.write(entry, first_version, "print('mine now')\n")
    second, _ = await me.write(entry, first, "print('mine now')\nprint('and more')\n")

    history = await test_client.get(f"{me.at}/entries/{entry}/history", headers=[test_student_header])
    oldest = history.json()["versions"][-1]
    assert (oldest["transaction"], oldest["size"]) == (str(first_version), len(starter.encode()))

    at_first = await test_client.get(
        f"{me.at}/entries/{entry}/content", params={"content": str(first_version)}, headers=[test_student_header]
    )
    assert at_first.json()["content"] == starter

    restore_version, answer = await me.write(entry, second, at_first.json()["content"])
    assert answer["rejected"] is False, answer
    newest = await test_client.get(f"{me.at}/entries/{entry}/content", headers=[test_student_header])
    assert (newest.json()["content"], newest.json()["version"]) == (starter, str(restore_version))
    assert await me.text_of(entry, first_version) == starter


async def test_a_clone_of_a_seeded_file_reads_correctly(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    test_activity: TestActivity,
):
    """And names the same stored text: a clone is a create like any other."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    starter = _starter()
    await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    placement = await place(
        workspace=test_workspace.id, files={"main.py": starter}, user=test_student.id
    )
    # The copy is the student's work in another activity: one work each.
    other = await CourseActivity(name=f"copy {uuid4()}", course_id=test_activity.course_id).create(test_session)
    target = await Workspace(name="copy", user_id=test_student.id, activity_id=other.id).create(test_session)
    copy = await _student_in(test_session, test_client, test_student, test_student_header, target.id)

    clone_result = await clone(source=test_workspace.id, target=target.id, user=test_student.id)

    [copy_entry] = [one.entry for one in clone_result.entries]
    newest = await test_client.get(f"{copy.at}/entries/{copy_entry}/content", headers=[test_student_header])
    assert newest.json()["content"] == starter
    [source] = await _rows(test_session, placement.entries[0].entry)
    assert source.seed == digest_of(starter)
    [copy_row] = await _rows(test_session, copy_entry)
    assert copy_row.seed == digest_of(starter)
