"""What changed on a person's screen since they last asked (`changes.py`).

The tutor is shown a file as it is now, and remembers only what it said about
it before. In a simulated class, a student swapped two flashcards as it had
told them to, and it answered "still showing the old version in the file":
nothing said the file was not the one it had judged. So a question says how
the files on screen differ from the last question's.
"""

from __future__ import annotations

from datetime import timedelta
from uuid import UUID

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import changes, screen
from llms.tutor.__tests__.screen import SUMMARY, _board, _code, _query
from llms.tutor.__tests__.workspace_tools import BUGGY, _make_view, _student
from llms.tutor.contract import EditorView, ScreenFile
from llms.tutor.models import ChatQuestion
from utils.time import now
from wsfs.minted import mint


async def _asked(
    session: TestSession, workspace: TestWorkspace, user: UUID, snapshot: UUID | None, minutes_ago: float
) -> None:
    question = ChatQuestion(id=mint(), workspace_id=workspace.id, user_id=user, snapshot=snapshot, text="?")
    question.timestamp = now() - timedelta(minutes=minutes_ago)
    session.add(question)
    await session.commit()


async def test_a_question_says_what_changed_in_the_files_on_screen_since_the_last_one(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Compared with the last question, not the first; nothing of a file
    that is as it was, or that is not on screen."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    deck_text = '{\n  "title": "Cells",\n  "back": "Four cells"\n}\n'
    deck = await me.create("cells.cards", deck_text)
    same = await me.create("same.py", "print(1)\n")
    behind = await me.create("behind.py", "print(2)\n")
    await _asked(test_session, test_workspace, test_student.id, await me.snapshot(), 9)
    await me.write(main, "# a first try\n" + BUGGY)
    await _asked(test_session, test_workspace, test_student.id, await me.snapshot(), 5)
    await me.write(main, "# a first try\n" + BUGGY.replace("average([])", "average([1])"))
    await me.write(deck, deck_text.replace("Four", "Two"))
    await me.write(behind, "print(3)\n")
    snapshot = await me.snapshot()

    view = _make_view(test_workspace, test_student.id, snapshot)
    cards = ScreenFile(entry=deck, path="cells.cards", editor=EditorView(kind="cards", model_text=deck_text))
    query = _query(_code(main, "main.py"), cards, _code(same, "same.py"), workspace_snapshot_id=snapshot)
    said = await changes.describe_changes(view, query)

    assert said.splitlines() == [
        "[Changed since their last question. What you said of these before was about them as they were then: "
        "- marks a line that was there, + one that is there now.]",
        "main.py:",
        "@@ line 5 @@",
        "-print(average([]))",
        "+print(average([1]))",
        "cells.cards:",
        "@@ line 3 @@",
        '-  "back": "Four cells"',
        '+  "back": "Two cells"',
    ], said
    context = await screen.build_up_front_context(view, query)
    assert said in context.text, "it goes with the question"


async def test_a_long_change_is_counted_and_a_board_s_is_only_said(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """A board's file is the drawing tool's records, which say nothing to a
    reader, and what is on it goes with the question anyway."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    long = await me.create("long.py", "x = 0\n")
    sketch = await me.create("sketch.board", '{"records": {}}')
    await _asked(test_session, test_workspace, test_student.id, await me.snapshot(), 5)
    new = await me.create("new.py", "y = 1\n")
    await me.write(long, "".join(f"value_{n} = {n}\n" for n in range(400)))
    await me.write(sketch, '{"records": {"shape:a": {}}}')
    snapshot = await me.snapshot()

    said = await changes.describe_changes(
        _make_view(test_workspace, test_student.id, snapshot),
        _query(
            _code(long, "long.py"),
            _board("sketch.board", SUMMARY, entry=sketch),
            _code(new, "new.py"),
            workspace_snapshot_id=snapshot,
        ),
    )
    assert said.splitlines()[1:] == [
        "long.py: too much to show: 1 line gone, 400 lines new",
        "sketch.board: changed",
        "new.py: not there then",
    ], said


async def test_nothing_is_said_with_nothing_to_compare(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """A first question; one asked after a question with no snapshot; and
    this very question, put again, which is a row already."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    before = await me.snapshot()
    await me.write(main, "print(1)\n")
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    query = _query(_code(main, "main.py"), workspace_snapshot_id=snapshot)
    assert await changes.describe_changes(view, query) == ""

    test_session.add(
        ChatQuestion(
            id=query.message_id, workspace_id=test_workspace.id, user_id=test_student.id, snapshot=before, text="?"
        )
    )
    await test_session.commit()
    assert await changes.describe_changes(view, query) == ""

    await _asked(test_session, test_workspace, test_student.id, None, 1)
    assert await changes.describe_changes(view, query) == ""
