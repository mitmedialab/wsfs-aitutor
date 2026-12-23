"""What the student did with a change the tutor offered, read back with the
transcript.

A change the tutor offers is a card with Apply and Dismiss
(`ProposedChange.svelte`, `ProposedAction.svelte`). Which one the student
pressed is kept against the question and the tool call, so a reload shows
the card as it was left rather than offering the change again. A card can be
pressed while its answer is still being written, before the answer has a row.
"""

from uuid import UUID, uuid4

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock
from database.models.user import User
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import kept
from llms.tutor.__tests__.kept import find_nothing
from llms.tutor import models as tutor
from wsfs import models as wsfs

WORDS = {"type": "text", "text": "Here is a fix."}

PART = {
    "type": "tool",
    "id": "call_1",
    "name": "propose_edit",
    "input": {"path": "main.py", "find": "len(xs)", "replace": "max(len(xs), 1)", "why": "no zero"},
    "result": {"ok": True, "text": "Offered.", "images": [], "data": {"status": "proposed", "path": "main.py", "line": 2}},
}
"""One edit the tutor offered, as `ChatAnswer.parts` records it."""


async def _subscribed(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> str:
    """The workspace's URL prefix, with the student allowed into it."""
    await create_tables_for_models(
        session,
        WorkspaceSubscription,
        ActivityRoleAccessBlock,
        ActivityUserAccessBlock,
        *wsfs.TABLES,
        *tutor.TABLES,
    )
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace.id).create(session)
    return f"/wsfs/workspaces/{workspace.id}"


async def _record_question(session: TestSession, user: UUID, workspace: TestWorkspace) -> UUID:
    """A question, not yet answered."""
    message_id = uuid4()
    session.add(tutor.ChatQuestion(id=message_id, workspace_id=workspace.id, user_id=user, text="can you fix it?"))
    await session.commit()
    return message_id


async def _record_answer(session: TestSession, message_id: UUID, user: UUID, workspace: TestWorkspace) -> None:
    """Its answer, offering `PART`, written as an answer is when it ends."""
    session.add(
        tutor.ChatAnswer(
            message_id=message_id, workspace_id=workspace.id, user_id=user, text="Here is a fix.", parts=await kept.keep([WORDS, PART], find_nothing)
        )
    )
    await session.commit()


async def _choose(client: TestClient, at: str, header: tuple[str, str], message_id: UUID, choice: str, call: str = "call_1"):
    return await client.post(
        f"{at}/chat/choices", json={"message_id": str(message_id), "call": call, "choice": choice}, headers=[header]
    )


async def _turn(client: TestClient, at: str, header: tuple[str, str]) -> dict:
    response = await client.get(f"{at}/chat", headers=[header])
    assert response.status_code == 200, response.text
    (turn,) = response.json()["turns"]
    return turn


async def test_an_applied_change_reads_back_applied(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await _subscribed(test_session, test_student, test_workspace)
    message_id = await _record_question(test_session, test_student.id, test_workspace)
    await _record_answer(test_session, message_id, test_student.id, test_workspace)
    assert (await _turn(test_client, at, test_student_header))["choices"] == {}

    response = await _choose(test_client, at, test_student_header, message_id, "applied")
    assert response.status_code == 204, response.text

    turn = await _turn(test_client, at, test_student_header)
    assert turn["choices"] == {"call_1": "applied"}
    assert turn["parts"] == [WORDS, PART], "what the tutor did is kept as it was"


async def test_a_card_pressed_before_its_answer_ends_is_kept(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await _subscribed(test_session, test_student, test_workspace)
    message_id = await _record_question(test_session, test_student.id, test_workspace)

    response = await _choose(test_client, at, test_student_header, message_id, "dismissed")
    assert response.status_code == 204, response.text
    turn = await _turn(test_client, at, test_student_header)
    assert (turn["answer"], turn["choices"]) == (None, {"call_1": "dismissed"})

    await _record_answer(test_session, message_id, test_student.id, test_workspace)
    turn = await _turn(test_client, at, test_student_header)
    assert (turn["answer"], turn["choices"]) == ("Here is a fix.", {"call_1": "dismissed"})


async def test_an_applied_change_stays_applied(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Dismissed and then applied (in another tab) is applied: the file was
    changed. Applied and then dismissed is still applied, for the same
    reason. Saying the same thing twice is answered the same way."""
    at = await _subscribed(test_session, test_student, test_workspace)
    message_id = await _record_question(test_session, test_student.id, test_workspace)
    await _record_answer(test_session, message_id, test_student.id, test_workspace)

    for choice, now in [("dismissed", "dismissed"), ("applied", "applied"), ("dismissed", "applied"), ("applied", "applied")]:
        response = await _choose(test_client, at, test_student_header, message_id, choice)
        assert response.status_code == 204, (choice, response.text)
        assert (await _turn(test_client, at, test_student_header))["choices"] == {"call_1": now}, choice


async def test_only_the_asker_says_what_they_did(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """A transcript is its asker's own, so a choice about somebody else's
    question -- or one nobody asked -- is not found."""
    at = await _subscribed(test_session, test_student, test_workspace)
    partner = await User(email=f"choices-partner-{uuid4().hex}@example.edu").create(test_session)
    theirs = await _record_question(test_session, partner.id, test_workspace)
    await _record_answer(test_session, theirs, partner.id, test_workspace)

    for message_id in (theirs, uuid4()):
        response = await _choose(test_client, at, test_student_header, message_id, "applied")
        assert response.status_code == 404, response.text

    mine = await _record_question(test_session, test_student.id, test_workspace)
    response = await _choose(test_client, at, test_student_header, mine, "maybe")
    assert response.status_code == 422, response.text
