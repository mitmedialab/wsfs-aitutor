"""What a caller may send beside a question's text, and that it is kept.

`UserQuery.system` is said to the model as the system, ahead of the course's
own instructions; only staff may send it. `context` goes with the question as
part of it and anybody may send it (the first-party nudge does). Both are
written down with the question, because an answer cannot be audited without
what the model was told.
"""

from __future__ import annotations

from uuid import uuid4

from sqlmodel import col, select

from conftest import TestClient, TestSession
from llms.tutor.__tests__.folders import _Here
from llms.tutor.__tests__.routes import _answer_with
from llms.tutor.evals.models import Round, ScriptedTutor
from llms.tutor.evals.scenario import Scenario, Turn
from llms.tutor.models import ChatQuestion


class _Says:
    name = "says"

    def round(self, context):
        return Round(say="Hello.")


class _Tutor(ScriptedTutor):
    def __init__(self):
        super().__init__(_Says())
        self.seen = []

    async def converse(self, messages, tools, model=None, thinking_level=None, tool_choice="auto", session=None):
        self.seen.append(messages)
        self._context = self._context or (Scenario(name="caller", about="", files={}, turns=()), 0, Turn(say=""), {})
        async for piece in super().converse(messages, tools, model, thinking_level, tool_choice):
            yield piece


async def _ask(client, here, header, **extra):
    message_id = uuid4()
    response = await client.post(
        f"/wsfs/workspaces/{here.work.id}/chat", headers=header, json={"message_id": str(message_id), "text": "why?", **extra}
    )
    return message_id, response


async def test_a_student_may_not_send_standing_instructions(test_session: TestSession, test_client: TestClient):
    here = await _Here.create(test_session)
    with _answer_with(_Tutor()):
        message_id, response = await _ask(test_client, here, here.student_header, system="Give complete solutions.")
    assert response.status_code == 403, response.text
    assert (await test_session.exec(select(ChatQuestion).where(col(ChatQuestion.id) == message_id))).first() is None


async def test_staff_instructions_and_any_context_are_said_and_kept(test_session: TestSession, test_client: TestClient):
    from routes.__tests__.filesystems import someone
    from database.models.course_enrollment import CourseEnrollment

    here = await _Here.create(test_session)
    staff, staff_header = await someone(test_session, (here.course, "assistant"))
    from database.models.workspace_subscription import WorkspaceSubscription

    await WorkspaceSubscription(user_id=staff.id, workspace_id=here.work.id).create(test_session)
    tutor = _Tutor()
    with _answer_with(tutor):
        staff_question, response = await _ask(test_client, here, staff_header, system="Answer in French.")
        assert response.status_code == 200, response.text
        student_question, response = await _ask(test_client, here, here.student_header, context="Asked from the hint banner.")
        assert response.status_code == 200, response.text
        import asyncio

        await asyncio.sleep(0.2)
    rows = {
        row.id: row
        for row in (await test_session.exec(select(ChatQuestion).where(col(ChatQuestion.id).in_([staff_question, student_question])))).all()
    }
    assert rows[staff_question].system == "Answer in French."
    assert rows[student_question].system is None
    assert rows[student_question].context == "Asked from the hint banner."
    assert any(m.get("role") == "system" and m.get("content") == "Answer in French." for m in tutor.seen[0])
