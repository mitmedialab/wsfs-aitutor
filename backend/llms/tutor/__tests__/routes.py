"""The tutor's routes, as the app mounts them.

They used to be part of the file system's router; these check that, mounted on
their own, they are still at the same URLs, still behind the same
authorization, and still reach the tutor and the tables they write. None of
them asks a model anything: each request stops before that, never needed to, or
is answered by a fake provider.
"""

import asyncio
import contextlib
from typing import Any
from uuid import uuid4

from sqlmodel import select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.providers import anthropic, openrouter
from llms.providers.__tests__ import anthropic_tools, openrouter_tools
from llms.providers.__tests__.fakes import Vendor, install
from llms.providers.anthropic import AnthropicProvider
from llms.providers.openrouter import OpenRouterProvider
from llms.tutor import models as tutor
from llms.tutor.generations import Generations
from llms.tutor.limits import Limits
from llms.tutor.llm import Tutor
from wsfs import models as wsfs


async def subscribed(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> str:
    """The workspace's URL prefix, with the student allowed into it."""
    await create_tables_for_models(
        session, WorkspaceSubscription, *wsfs.TABLES, *tutor.TABLES
    )
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace.id).create(session)
    return f"/wsfs/workspaces/{workspace.id}"


async def test_an_empty_conversation(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await subscribed(test_session, test_student, test_workspace)
    response = await test_client.get(f"{at}/chat", headers=[test_student_header])
    assert response.status_code == 200, response.text
    assert response.json() == {"turns": [], "more": False}


async def test_a_model_nobody_offers_is_refused_before_anything_is_written(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch,
):
    # A tutor that has a key, so that it offers something to refuse against
    # (one without answers every question by saying it is not set up).
    with _answer_with(_tutor_with(monkeypatch, CLAUDE_API_KEY="k")):
        at = await subscribed(test_session, test_student, test_workspace)
        response = await test_client.post(
            f"{at}/chat",
            headers=[test_student_header],
            json={"message_id": str(uuid4()), "text": "hello?", "model": "no-such-model"},
        )
        assert response.status_code == 422, response.text
        assert "no such model" in response.text
        transcript = await test_client.get(f"{at}/chat", headers=[test_student_header])
        assert transcript.json()["turns"] == []


async def test_hearing_an_answer_nobody_is_giving(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    at = await subscribed(test_session, test_student, test_workspace)
    response = await test_client.get(
        f"{at}/chat/stream", params={"token": "nobody"}, headers=[test_student_header]
    )
    assert response.status_code == 404


async def test_a_stranger_is_kept_out(
    test_session: TestSession,
    test_client: TestClient,
    test_workspace: TestWorkspace,
    test_admin_header: tuple[str, str],
):
    """Not subscribed to the workspace: refused by the host's `authorize`."""
    await create_tables_for_models(
        test_session, WorkspaceSubscription, *wsfs.TABLES, *tutor.TABLES
    )
    response = await test_client.get(
        f"/wsfs/workspaces/{test_workspace.id}/chat", headers=[test_admin_header]
    )
    assert response.status_code in (401, 403, 404), response.text




# -- which models are offered, by which keys are set -------------------------


@contextlib.contextmanager
def _answer_with(tutor, limits: Limits = Limits()):
    """The routes answering with `tutor`, within `limits`, for the length of
    the block. Gives the generations, to wait for (`_kept`)."""
    from main import app
    from llms.tutor.routes import generations_dependency
    from database.sqlmodel_utils.associations import now

    # ONE, for every request in the block: a question's answer is found again
    # by its token, in the Generations that is giving it.
    generations = Generations(tutor, now, limits=limits)
    app.dependency_overrides[generations_dependency] = lambda: generations
    try:
        yield generations
    finally:
        app.dependency_overrides.pop(generations_dependency, None)


async def _kept(generations: Generations) -> None:
    """Until every answer under way has ended and is written down, which is a
    moment after whoever listens has heard the end."""
    await asyncio.gather(*list(generations._running_tasks))  # pyright: ignore[reportPrivateUsage]


def _tutor_with(monkeypatch, **keys: str | None):
    """A `Tutor` built as `deployed.py` builds one, with only these keys set."""
    import llms.providers.anthropic as anthropic
    import llms.providers.google as google
    import llms.providers.openai as openai
    import llms.providers.openrouter as openrouter

    for module, name in (
        (anthropic, "CLAUDE_API_KEY"),
        (google, "GEMINI_API_KEY"),
        (openai, "OPENAI_API_KEY"),
        (openrouter, "OPENROUTER_API_KEY"),
    ):
        monkeypatch.setattr(module, "api_key", keys.get(name))
    return Tutor(model=keys.get("TUTOR_MODEL"))


def test_with_no_key_the_tutor_is_not_configured(monkeypatch):
    tutor = _tutor_with(monkeypatch)

    assert not tutor.is_configured
    assert tutor.offered_models == ()


def test_the_default_is_the_first_provider_with_a_key(monkeypatch):
    only_openai = _tutor_with(monkeypatch, OPENAI_API_KEY="k")
    assert only_openai.is_configured
    assert only_openai.model == "gpt-5.6-terra"
    assert only_openai.offered_models == ("gpt-5.6-terra", "gpt-6.1-terra", "gpt-6.2-sol")

    two = _tutor_with(monkeypatch, OPENAI_API_KEY="k", CLAUDE_API_KEY="k")
    assert two.model == "claude-sonnet-5"
    assert {model.split("-")[0] for model in two.offered_models} == {"claude", "gpt"}


def test_tutor_model_overrides_the_default(monkeypatch):
    tutor = _tutor_with(
        monkeypatch, CLAUDE_API_KEY="k", GEMINI_API_KEY="k", TUTOR_MODEL="gemini-3.8-flash"
    )
    assert tutor.model == "gemini-3.8-flash"
    assert tutor.offered_models[0] == "gemini-3.8-flash"


def test_a_model_whose_provider_has_no_key_is_not_configured(monkeypatch):
    tutor = _tutor_with(monkeypatch, CLAUDE_API_KEY="k", TUTOR_MODEL="gpt-5.6-terra")
    assert not tutor.is_configured


async def test_a_question_to_a_tutor_with_no_key_is_told_why(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch,
):
    from llms.tutor.routes import NOT_CONFIGURED

    with _answer_with(_tutor_with(monkeypatch)):
        at = await subscribed(test_session, test_student, test_workspace)
        # As the panel asks: naming a level, sometimes a model, neither of
        # which a tutor with no key has. Told why, not refused as malformed.
        for extra_fields in ({}, {"thinking_level": "low"}, {"model": "claude-sonnet-5", "thinking_level": "default"}):
            response = await test_client.post(
                f"{at}/chat",
                headers=[test_student_header],
                json={"message_id": str(uuid4()), "text": "hello?", **extra_fields},
            )
            assert response.status_code == 200, (extra_fields, response.text)
            stream_response = await test_client.get(
                f"{at}/chat/stream",
                params={"token": response.json()["token"]},
                headers=[test_student_header],
            )
            assert NOT_CONFIGURED in stream_response.text, extra_fields


async def _ask_and_hear(client: TestClient, at: str, header: TestStudentHeader, **query: Any) -> str:
    """Ask, hear the whole answer, and give the stream as it came."""
    response = await client.post(f"{at}/chat", headers=[header], json={"message_id": str(uuid4()), "text": "hello?", **query})
    assert response.status_code == 200, response.text
    heard = await client.get(f"{at}/chat/stream", params={"token": response.json()["token"]}, headers=[header])
    await asyncio.sleep(0.1)  # the row is written just after the stream ends
    return heard.text


async def test_a_provider_is_told_which_questions_are_one_conversation_and_not_whose(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch,
):
    install(monkeypatch, openrouter, vendor := Vendor(openrouter_tools.ANSWER, openrouter_tools.ANSWER))
    with _answer_with(Tutor(model="moonshotai/kimi-k3", providers=(OpenRouterProvider(),), fallback=None)):
        at = await subscribed(test_session, test_student, test_workspace)
        await _ask_and_hear(test_client, at, test_student_header)
        await _ask_and_hear(test_client, at, test_student_header)
    first, second = (request["extra_body"]["session_id"] for request in vendor.requests)
    assert first == second
    for one in (test_student.id, test_workspace.id):
        assert one.hex not in str(vendor.requests) and str(one) not in str(vendor.requests)


# -- what an answer cost -----------------------------------------------------


async def test_what_an_answer_cost_is_kept_with_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch,
):
    """Every count the provider gave, its thinking and its hour-long cache
    writes apart, since each has a price of its own (`llms/prices.py`)."""
    started = anthropic_tools.event(
        type="message_start",
        message={
            **anthropic_tools.started().message.model_dump(),
            "usage": {
                "input_tokens": 100,
                "output_tokens": 1,
                "cache_read_input_tokens": 50,
                "cache_creation_input_tokens": 900,
                "cache_creation": {"ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 700},
            },
        },
    )
    ended = anthropic_tools.event(
        type="message_delta",
        delta={"stop_reason": "end_turn", "stop_sequence": None},
        usage={"output_tokens": 30, "output_tokens_details": {"thinking_tokens": 12}},
    )
    install(monkeypatch, anthropic, Vendor([started, *anthropic_tools.ANSWER[1:-2], ended]))
    with _answer_with(Tutor(providers=(AnthropicProvider(),), fallback=None)):
        at = await subscribed(test_session, test_student, test_workspace)
        await _ask_and_hear(test_client, at, test_student_header)
    [usage] = (await test_session.exec(select(tutor.ChatUsage))).all()
    counted = (usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens)
    assert (counted, usage.thinking_tokens, usage.cache_write_1h_tokens) == ((100, 30, 50, 900), 12, 700)
