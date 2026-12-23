"""Nothing that holds work is deleted from under it, and who wrote a log row is kept.

A file's text is a delta chain folded through every row of it, whoever wrote
it. With ON DELETE CASCADE from `users`, deleting somebody who had written in
another person's file took their deltas with them and left the file
unreadable (audit F8). The database now refuses to delete them, and refuses
the same for whatever else holds work (migration 0008_work_is_not_deleted). What
does delete it is `scripts/delete_people.py`, on purpose.
"""

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs

from .records import _student_in


async def test_the_author_of_a_log_row_cannot_be_deleted_from_under_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, first = await me.create("main.py", "one\n")
    second, answer = await me.write(entry, first, "one\ntwo\n")
    assert answer["rejected"] is False, answer

    async with db.engine.connect() as connection:
        # Whichever is looked at first refuses: a log row, or their workspace.
        with pytest.raises(IntegrityError, match="_user_id_fkey"):
            await connection.execute(text("DELETE FROM users WHERE id = :id"), {"id": test_student.id})
        await connection.rollback()

    assert await me.text_of(entry, first) == "one\n"
    assert await me.text_of(entry, second) == "one\ntwo\n"
