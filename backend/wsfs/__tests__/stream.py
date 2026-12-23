"""What a client that was away is told when it comes back: every change it
missed, in order, read from the logs."""

from sqlalchemy import event

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.contract import Event

from .records import _student_in  # pyright: ignore[reportPrivateUsage]


async def test_catching_up_costs_the_same_statements_however_much_was_missed(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    statements: list[str] = []

    def note(conn, cursor, statement, *rest):
        statements.append(statement)

    async def catch_up(after: int):
        statements.clear()
        async with get_backend().database.session() as session:
            event.listen(db.engine.sync_engine, "before_cursor_execute", note)
            try:
                missed = await get_backend().schema.stream.since(session, test_workspace.id, after)
            finally:
                event.remove(db.engine.sync_engine, "before_cursor_execute", note)
        return missed, len(statements)

    # Two files, written to in turn: consecutive events are about different entries.
    sent = []
    latest = {}
    for name in ("one.py", "two.py"):
        entry, version = await me.create(name, "")
        sent.append((Event.CREATE, entry, version))
        latest[entry] = version
    for number in range(10):
        for entry in latest:
            latest[entry], answer = await me.write(entry, latest[entry], f"{number}")
            assert answer["rejected"] is False, answer
            sent.append((Event.WRITE, entry, latest[entry]))

    everything, for_everything = await catch_up(0)
    last_two, for_two = await catch_up(everything[-3].position)
    told = [(one.event.type, one.event.id, one.event.transaction) for one in everything]
    assert told == sent
    assert [(one.event.type, one.event.id, one.event.transaction) for one in last_two] == sent[-2:]
    assert for_everything == for_two, statements

    nothing, for_nothing = await catch_up(everything[-1].position)
    assert nothing == [] and for_nothing < for_two
