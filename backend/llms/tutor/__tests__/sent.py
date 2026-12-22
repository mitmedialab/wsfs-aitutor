"""Which files went with a question, read back with the transcript
(`Turn.sent`).

The prefill keeps its reads with the answer (`ChatPrefill`). The transcript
names the files they read, each as its text or as a picture, so a student
or a teacher can see what the tutor was given without asking it: paths,
never what was in them. A question whose answer kept nothing says nothing.
"""

from uuid import uuid4

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import models as tutor
from llms.tutor.__tests__.choices import _subscribed  # pyright: ignore[reportPrivateUsage]


async def _asked(session: TestSession, student: TestStudent, workspace: TestWorkspace, text: str) -> tutor.ChatAnswer:
    """A question and its answer, as they are written when the answer ends."""
    message_id = uuid4()
    session.add(tutor.ChatQuestion(id=message_id, workspace_id=workspace.id, user_id=student.id, text=text))
    await session.commit()
    answer = tutor.ChatAnswer(message_id=message_id, workspace_id=workspace.id, user_id=student.id, text="An answer.")
    session.add(answer)
    await session.commit()
    return answer


async def test_the_files_a_question_went_with_read_back_with_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await _subscribed(test_session, test_student, test_workspace)
    with_files = await _asked(test_session, test_student, test_workspace, "what does it do?")
    test_session.add(
        tutor.ChatPrefill(
            answer_id=with_files.id,
            outcome="decided",
            decider="jev",
            milliseconds=40,
            rule=["read_file main.py", "read_board left.board picture"],
            probabilities={"read_file notes.md": 0.9, "read_run_output main.py": 0.8},
            chosen=["read_file notes.md", "read_run_output main.py"],
        )
    )
    with_nothing = await _asked(test_session, test_student, test_workspace, "hello?")
    test_session.add(tutor.ChatPrefill(answer_id=with_nothing.id, outcome="rule", milliseconds=3))
    await _asked(test_session, test_student, test_workspace, "from before the prefill")
    await test_session.commit()

    response = await test_client.get(f"{at}/chat", headers=[test_student_header])
    assert response.status_code == 200, response.text
    sent = {turn["text"]: turn["sent"] for turn in response.json()["turns"]}
    assert sent == {
        "what does it do?": [
            {"path": "main.py", "picture": False},
            {"path": "left.board", "picture": True},
            {"path": "notes.md", "picture": False},
        ],
        "hello?": [],
        "from before the prefill": None,
    }, "what a run printed is not a file's, and an answer that kept nothing says nothing"
