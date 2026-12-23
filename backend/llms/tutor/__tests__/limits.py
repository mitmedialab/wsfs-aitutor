"""What the tutor may spend (`limits.py`): as a deployment sets it, and as the
route that asks holds a person to it."""

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlmodel import func, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import briefing
from llms.tutor.evals.models import Round, ScriptedTutor
from llms.tutor.evals.scenario import Scenario, Turn
from llms.tutor.limits import Limits, from_environment
from llms.tutor.models import ChatAnswer, ChatQuestion, ChatUsage

from .routes import _answer_with, _kept, _tutor_with, subscribed

SONNET = "claude-sonnet-5"
UNLIMITED = Limits(answers_at_once=None, questions_per_hour=None, dollars_per_person=None)


def test_unset_is_the_default_and_nought_is_no_limit():
    assert from_environment({}) == Limits()
    assert from_environment({"TUTOR_MOST_TOKENS_PER_ANSWER": ""}) == Limits(), "as `.env.example` leaves it"
    assert from_environment({"TUTOR_MOST_TOKENS_PER_ANSWER": "50000"}).tokens_per_answer == 50_000
    assert from_environment({"TUTOR_MOST_TOKENS_PER_ANSWER": "0"}).tokens_per_answer is None
    assert from_environment({"TUTOR_MOST_DOLLARS_PER_PERSON_PER_DAY": "2.50"}).dollars_per_person == 2.5


@pytest.mark.parametrize("typo", ["300k", "-1", "none", "2.5", "inf"])
def test_a_typo_leaves_the_default_in_force_and_is_logged(typo: str, caplog: pytest.LogCaptureFixture):
    assert from_environment({"TUTOR_MOST_TOKENS_PER_ANSWER": typo}) == Limits()
    assert "TUTOR_MOST_TOKENS_PER_ANSWER" in caplog.text


class _Held(ScriptedTutor):
    """A tutor that says nothing until it is let go."""

    def __init__(self) -> None:
        class Says:
            name = "says"

            def round(self, context: Any) -> Round:
                return Round(say="Hello.")

        super().__init__(Says())
        self.asked = 0
        self.let_go = asyncio.Event()
        self._context = (Scenario(name="held", about="", files={}, turns=()), 0, Turn(say=""), {})

    async def converse(self, messages, tools, model=None, thinking_level=None, tool_choice="auto", session=None):
        self.asked += 1
        await self.let_go.wait()
        async for piece in super().converse(messages, tools, model, thinking_level, tool_choice):
            yield piece


async def _ask(client: TestClient, at: str, header: TestStudentHeader) -> Any:
    return await client.post(f"{at}/chat", headers=[header], json={"message_id": str(uuid4()), "text": "hello?"})


async def _count(session: TestSession) -> int:
    return (await session.exec(select(func.count()).select_from(ChatQuestion))).one()


async def test_questions_sent_all_at_once_are_answered_two_at_a_time_and_the_rest_are_not_written(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """A script's burst: each arrives before any other is written, so they are
    counted in the process and not in the database."""
    at = await subscribed(test_session, test_student, test_workspace)
    with _answer_with(tutor := _Held()) as generations:
        answers = await asyncio.gather(*(_ask(test_client, at, test_student_header) for _ in range(20)))
        refused = [one for one in answers if one.status_code == 429]
        assert (len(answers) - len(refused), len(refused)) == (2, 18)
        assert refused[0].json()["detail"] == "The tutor is still answering 2 of your questions. Ask again when it has finished."
        assert await _count(test_session) == 2
        assert tutor.asked <= 2

        tutor.let_go.set()
        await _kept(generations)
        assert (await _ask(test_client, at, test_student_header)).status_code == 200, "their places are free again"
        await _kept(generations)


async def test_a_question_that_could_not_be_put_to_the_tutor_gives_its_place_back(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    at = await subscribed(test_session, test_student, test_workspace)

    async def fail(*_: Any, **__: Any) -> None:
        raise RuntimeError("no briefing")

    (tutor := _Held()).let_go.set()
    with _answer_with(tutor, Limits(answers_at_once=1)) as generations:
        with monkeypatch.context() as broken:
            broken.setattr(briefing, "brief_tutor", fail)
            with pytest.raises(RuntimeError):
                await _ask(test_client, at, test_student_header)
        assert (await _ask(test_client, at, test_student_header)).status_code == 200
        await _kept(generations)


async def test_one_person_may_ask_so_many_in_an_hour_and_is_told_when_to_ask_again(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await subscribed(test_session, test_student, test_workspace)

    async def asked(minutes_ago: float) -> None:
        when = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        test_session.add(ChatQuestion(id=uuid4(), workspace_id=test_workspace.id, user_id=test_student.id, text="?", timestamp=when))
        await test_session.commit()

    (tutor := _Held()).let_go.set()
    with _answer_with(tutor, Limits(questions_per_hour=3)) as generations:
        for minutes_ago in (90, 61, 50.5, 20):
            await asked(minutes_ago)
        assert (await _ask(test_client, at, test_student_header)).status_code == 200, "two in the last hour"
        refused = await _ask(test_client, at, test_student_header)
        assert refused.status_code == 429
        assert refused.json()["detail"] == (
            "You have asked the tutor 3 questions in the last hour, which is as many as it takes from one person."
            " You can ask again in 10 minutes."
        )
        assert await _count(test_session) == 5, "nothing written for the one refused"
        await _kept(generations)


async def _spend(session: TestSession, person: UUID, workspace: UUID, dollars: int, hours_ago: float) -> None:
    """An answer of `person`'s that used $2 of plain input a million tokens."""
    when = datetime.now(timezone.utc) - timedelta(hours=hours_ago)
    question = ChatQuestion(id=uuid4(), workspace_id=workspace, user_id=person, text="?", timestamp=when)
    session.add(question)
    await session.flush()
    answer = ChatAnswer(message_id=question.id, workspace_id=workspace, user_id=person, model=SONNET, timestamp=when)
    session.add(answer)
    await session.flush()
    session.add(ChatUsage(answer_id=answer.id, input_tokens=dollars * 500_000, output_tokens=0, timestamp=when))
    await session.commit()


async def test_a_day_s_spending_is_limited_for_one_person_and_for_everybody(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    test_admin: Any,
):
    at = await subscribed(test_session, test_student, test_workspace)
    (tutor := _Held()).let_go.set()

    async def outcome(limits: Limits) -> tuple[int, str]:
        with _answer_with(tutor, limits) as generations:
            response = await _ask(test_client, at, test_student_header)
            await _kept(generations)
            return response.status_code, response.json().get("detail", "")

    await _spend(test_session, test_student.id, test_workspace.id, dollars=9, hours_ago=25)
    await _spend(test_session, test_student.id, test_workspace.id, dollars=3, hours_ago=20)
    await _spend(test_session, test_admin.id, test_workspace.id, dollars=4, hours_ago=1)
    assert (await outcome(Limits()))[0] == 200, "$3 of their own in the last day"
    assert (await outcome(Limits(dollars_in_all=7.5)))[0] == 200

    status, said = await outcome(Limits(dollars_per_person=3))
    assert (status, said[:52]) == (429, "The tutor has done as much for you in the last day a")
    status, said = await outcome(Limits(dollars_in_all=7))
    assert (status, said[:57]) == (429, "The tutor has reached what it may spend in a day, for eve")
    assert (await outcome(UNLIMITED))[0] == 200


async def test_a_question_no_model_is_asked_is_not_limited(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    """It is told why there is no tutor, however often it asks."""
    at = await subscribed(test_session, test_student, test_workspace)
    with _answer_with(_tutor_with(monkeypatch), Limits(answers_at_once=1, questions_per_hour=1)) as generations:
        for _ in range(3):
            assert (await _ask(test_client, at, test_student_header)).status_code == 200
        await _kept(generations)
