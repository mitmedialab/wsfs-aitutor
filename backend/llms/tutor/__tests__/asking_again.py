"""The same question sent again -- a request whose answer was lost on the way,
sent once more by the client -- is answered with the answer it has, never with
a second one: that would be paid for twice, and one of the two be lost."""

from __future__ import annotations

import asyncio
import json
from typing import Any
from uuid import uuid4

import pytest
from sqlmodel import func, select

from conftest import TestAdmin, TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from llms.providers.base import ToolCall
from llms.tutor import briefing
from llms.tutor.limits import Limits
from llms.tutor.models import ChatAnswer, ChatQuestion

from .generations import _Scripted
from .limits import _Held
from .routes import _answer_with, _kept, subscribed

SHOW = ToolCall("c1", "file_history", {"path": "nowhere.py"})


def _events(heard: Any) -> list[dict[str, Any]]:
    return [json.loads(line.removeprefix("data: ")) for line in heard.text.split("\n") if line.startswith("data: ")]


async def _rows(session: TestSession, model: Any) -> int:
    return (await session.exec(select(func.count()).select_from(model))).one()


async def test_sent_again_while_it_is_being_answered_it_is_told_where_to_hear_that_answer(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """At the same time too, when neither has been written yet. It takes no
    second place among those in progress, of which there is only one here."""
    at = await subscribed(test_session, test_student, test_workspace)
    question = {"message_id": str(uuid4()), "text": "why?"}

    async def ask() -> Any:
        return await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)

    with _answer_with(tutor := _Held(), Limits(answers_at_once=1)) as generations:
        receipts = [one.json() for one in await asyncio.gather(ask(), ask(), ask())]
        receipts.append((await ask()).json())
        assert receipts == [receipts[0]] * 4

        tutor.let_go.set()
        await _kept(generations)
        assert (await ask()).json() == receipts[0], "and a moment after"
        assert (tutor.asked, await _rows(test_session, ChatQuestion), await _rows(test_session, ChatAnswer)) == (1, 1, 1)


async def test_sent_again_once_its_answer_is_written_it_hears_that_one(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """By a server that has no memory of it: words, calls and how it ended, as
    they are kept. Nothing is asked of the browser again."""
    at = await subscribed(test_session, test_student, test_workspace)
    question = {"message_id": str(uuid4()), "text": "why?"}

    async def ask_and_hear() -> list[dict[str, Any]]:
        asked = await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)
        assert asked.status_code == 200, asked.text
        return _events(
            await test_client.get(f"{at}/chat/stream", params={"token": asked.json()["token"]}, headers=[test_student_header])
        )

    def said(events: list[dict[str, Any]]) -> list[Any]:
        return [
            {key: (one["tool"] or {}).get(key) for key in ("id", "name", "input", "client", "ok", "text")} if one["tool"] else one["delta"] or one["text"]
            for one in events
        ]

    rounds = iter([["Let me ", "look. ", SHOW], ["Here."]])
    with _answer_with(_Scripted(rounds=lambda _: next(rounds))) as generations:
        heard = await ask_and_hear()
        await _kept(generations)
    with _answer_with(second := _Scripted(rounds=lambda _: ["Another answer."])):
        heard_again = await ask_and_hear()
        assert second.conversations == []
    assert said(heard_again) == ["Let me look. ", *said(heard)[2:]]
    assert heard_again[-1] == heard[-1]
    assert await _rows(test_session, ChatAnswer) == 1


async def test_somebody_else_s_question_is_not_answered_to_whoever_names_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_admin: TestAdmin,
    test_admin_header: tuple[str, str],
    test_workspace: TestWorkspace,
):
    """While it is in hand, as when it is written (`has_question`)."""
    at = await subscribed(test_session, test_student, test_workspace)
    await WorkspaceSubscription(user_id=test_admin.id, workspace_id=test_workspace.id).create(test_session)
    question = {"message_id": str(uuid4()), "text": "why?"}
    with _answer_with(tutor := _Held()) as generations:
        assert (await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)).status_code == 200
        other = await test_client.post(f"{at}/chat", headers=[test_admin_header], json=question)
        assert (other.status_code, "token" in other.json()) == (409, False)
        tutor.let_go.set()
        await _kept(generations)


async def test_one_whose_first_request_came_to_nothing_is_answered_as_if_it_were_the_first(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    """Also when it was waiting for the first; and it was counted against the
    hour when it was written, so it is not refused for being itself."""
    at = await subscribed(test_session, test_student, test_workspace)
    question = {"message_id": str(uuid4()), "text": "why?"}
    brief, is_briefing, go_on = briefing.brief_tutor, asyncio.Event(), asyncio.Event()

    async def fail_once(*args: Any, **more: Any) -> Any:
        if not is_briefing.is_set():
            is_briefing.set()
            await go_on.wait()
            raise RuntimeError("no briefing")
        return await brief(*args, **more)

    async def ask() -> Any:
        return await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)

    monkeypatch.setattr(briefing, "brief_tutor", fail_once)
    (tutor := _Held()).let_go.set()
    with _answer_with(tutor, Limits(answers_at_once=1, questions_per_hour=1)) as generations:
        first = asyncio.create_task(ask())
        await is_briefing.wait()
        second = asyncio.create_task(ask())
        await asyncio.sleep(0.05)
        assert not second.done(), "it waits to see what comes of the first"
        go_on.set()
        with pytest.raises(RuntimeError):
            await first
        assert (await second).status_code == 200
        await _kept(generations)
        assert (tutor.asked, await _rows(test_session, ChatQuestion), await _rows(test_session, ChatAnswer)) == (1, 1, 1)


async def test_one_put_to_the_tutor_again_is_said_to_it_once(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
):
    """It is a row by then, and no earlier question of itself."""
    at = await subscribed(test_session, test_student, test_workspace)
    question = {"message_id": str(uuid4()), "text": "why?"}

    async def fail(*_: Any, **__: Any) -> Any:
        raise RuntimeError("no briefing")

    with _answer_with(tutor := _Scripted(rounds=lambda _: ["Because."])) as generations:
        with monkeypatch.context() as failing, pytest.raises(RuntimeError):
            failing.setattr(briefing, "brief_tutor", fail)
            await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)
        assert (await test_client.post(f"{at}/chat", headers=[test_student_header], json=question)).status_code == 200
        await _kept(generations)
    [(messages, _)] = tutor.conversations
    assert len([one for one in messages if one["role"] == "user"]) == 1
