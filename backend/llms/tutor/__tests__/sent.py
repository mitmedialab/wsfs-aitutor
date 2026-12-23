"""What went with a question, and what was in front of the person, read
back with the transcript (`Turn.sent`, `Turn.files_on_screen`,
`Turn.tabs_behind`).

The prefill keeps its reads with the answer (`ChatPrefillRead`), by entry
and run. The transcript gives them back so a student or a teacher can see
what the tutor was given without asking it -- a file's text, a picture, what
a run printed -- and the panel reads what each gave from the question's
snapshot. A read a decider said no to did not go, and is not said to have.
A question whose answer kept nothing says nothing.
"""

from uuid import uuid4

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import models as tutor
from llms.tutor import tutor as tutoring
from llms.tutor.contract import EditorView, ScreenFile
from llms.tutor.__tests__.screen import _board, _code, _query  # pyright: ignore[reportPrivateUsage]
from llms.tutor.__tests__.workspace_tools import _student  # pyright: ignore[reportPrivateUsage]


async def _asked(session: TestSession, student: TestStudent, workspace: TestWorkspace, text: str) -> tutor.ChatAnswer:
    """A question and its answer, as they are written when the answer ends."""
    message_id = uuid4()
    session.add(tutor.ChatQuestion(id=message_id, workspace_id=workspace.id, user_id=student.id, text=text))
    await session.commit()
    answer = tutor.ChatAnswer(message_id=message_id, workspace_id=workspace.id, user_id=student.id, text="An answer.")
    session.add(answer)
    await session.commit()
    return answer


async def test_what_went_with_a_question_reads_back_by_entry_the_rule_s_first(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", "print(1 / 0)\n")
    board = await me.create("left.board", "{}")
    notes = await me.create("notes.md", "# Notes\n")
    helpers = await me.create("helpers.py", "x = 1\n")

    with_reads = await _asked(test_session, test_student, test_workspace, "what does it do?")
    kept = tutor.ChatPrefill(answer_id=with_reads.id, outcome="decided", decider="test", milliseconds=40, text_budget=12_000)
    test_session.add(kept)
    await test_session.flush()
    test_session.add_all(
        [
            tutor.ChatPrefillRead(prefill_id=kept.id, entry_id=helpers, sent=False, probability=0.1),
            tutor.ChatPrefillRead(prefill_id=kept.id, entry_id=notes, sent=True, probability=0.9),
            tutor.ChatPrefillRead(prefill_id=kept.id, entry_id=main, rule=True, sent=True),
            tutor.ChatPrefillRead(prefill_id=kept.id, entry_id=board, picture=True, rule=True, sent=True),
        ]
    )
    with_nothing = await _asked(test_session, test_student, test_workspace, "hello?")
    test_session.add(tutor.ChatPrefill(answer_id=with_nothing.id, outcome="rule", milliseconds=3, text_budget=12_000))
    await _asked(test_session, test_student, test_workspace, "refused")
    await test_session.commit()

    response = await test_client.get(f"/wsfs/workspaces/{test_workspace.id}/chat", headers=[test_student_header])
    assert response.status_code == 200, response.text
    sent = {turn["text"]: turn["sent"] for turn in response.json()["turns"]}
    assert sent["what does it do?"][2:] == [{"entry": str(notes), "execution": None, "picture": False}]
    assert sorted(map(str, sent["what does it do?"][:2])) == sorted(
        map(
            str,
            [
                {"entry": str(main), "execution": None, "picture": False},
                {"entry": str(board), "execution": None, "picture": True},
            ],
        )
    ), "the rule's first; what a decider said no to did not go"
    assert sent["hello?"] == [] and sent["refused"] is None, "an answer that kept nothing says nothing"


async def test_what_was_in_front_of_them_is_each_file_once_with_its_editor_focus_and_picture_and_the_tabs_behind(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", "print(1)\n")
    board = await me.create("left.board", "{}")
    notes = await me.create("notes.md", "# Notes\n")
    query = _query(
        _code(main, "main.py"),
        _board("left.board", {"items": []}, picture="a" * 64, entry=board),
        _code(main, "main.py"),
        focused_path="left.board",
        background_tab_paths=["notes.md", "main.py", "nowhere.md"],
    )
    question, *rows = tutoring.build_question_rows(test_workspace.id, test_student.id, query, {"notes.md": notes, "main.py": main})
    test_session.add(question)
    await test_session.flush()
    test_session.add_all(rows)
    await test_session.commit()

    response = await test_client.get(f"/wsfs/workspaces/{test_workspace.id}/chat", headers=[test_student_header])
    assert response.status_code == 200, response.text
    [turn] = response.json()["turns"]
    assert sorted((one["entry"], one["editor"], one["focused"], one["picture"] or "") for one in turn["files_on_screen"]) == sorted(
        [(str(main), "code", False, ""), (str(board), "board", True, "a" * 64)]
    ), "a file shown twice is one file"
    assert turn["tabs_behind"] == [str(notes)], "a tab already on screen, or naming no file, is not a tab behind"


async def test_each_read_that_went_is_made_again_at_the_snapshot_for_the_asker_alone(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The panel shows what the tutor was given by asking for it again
    (`routes.read_sent_again`): the file's text as the question's snapshot
    has it, though it changed since; what one run printed; a board's
    picture as they asked. A document's text and picture both. The list of a
    board's items is not kept, and it says so."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", "print(1 / 0)\n")
    board = await me.create("left.board", "{}")
    deck = await me.create("cells.cards", '{"cards": ["mitosis"]}')
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stderr", "text": "ZeroDivisionError: division by zero\n"}],
        ok=False,
    )
    assert answer["rejected"] is False, answer
    await me.write(main, "print('changed since')\n")
    query = _query(
        _code(main, "main.py", execution_ids=[run]),
        _board("left.board", {"items": []}, picture="b" * 64, entry=board),
        ScreenFile(entry=deck, path="cells.cards", editor=EditorView(kind="cards", picture_sha256="c" * 64)),
        workspace_snapshot_id=snapshot,
    )
    question, *rows = tutoring.build_question_rows(test_workspace.id, test_student.id, query)
    test_session.add(question)
    await test_session.flush()
    test_session.add_all(rows)
    await test_session.commit()
    at = f"/wsfs/workspaces/{test_workspace.id}/chat/{query.message_id}/sent"

    async def read(**params: str) -> dict:
        response = await test_client.get(at, params=params, headers=[test_student_header])
        assert response.status_code == 200, response.text
        return response.json()

    text = await read(entry=str(main))
    assert text["ok"] and "print(1 / 0)" in text["text"] and "changed since" not in text["text"], text
    printed = await read(entry=str(main), execution=str(run))
    assert printed["ok"] and "ZeroDivisionError" in printed["text"] and "raised an error" in printed["text"], printed
    pictured = await read(entry=str(board), picture="true")
    assert pictured["ok"] and pictured["images"] == ["b" * 64], pictured
    whole = await read(entry=str(board))
    assert whole["images"] == ["b" * 64] and "not kept" in whole["text"], whole
    document = await read(entry=str(deck))
    assert document["images"] == ["c" * 64] and '{"cards": ["mitosis"]}' in document["text"], document

    nobody = await test_client.get(
        f"/wsfs/workspaces/{test_workspace.id}/chat/{uuid4()}/sent", params={"entry": str(main)}, headers=[test_student_header]
    )
    assert nobody.status_code == 404, "a question not theirs is no question"
