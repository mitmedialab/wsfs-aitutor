"""The tutor's routes, as the app mounts them.

They used to be part of the file system's router; these check that, mounted on
their own, they are still at the same URLs, still behind the same
authorization, and still reach the tutor and the tables they write. None of
them asks a model anything: each request stops before that, or never needed to.
"""

import contextlib
from uuid import uuid4

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import models as tutor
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
def _answer_with(tutor):
    """The routes answering with `tutor`, for the length of the block."""
    from main import app
    from llms.tutor import tutor as tutoring
    from llms.tutor.routes import generations_dependency
    from database.sqlmodel_utils.associations import now

    # ONE, for every request in the block: a question's answer is found again
    # by its token, in the Generations that is giving it.
    generations = tutoring.Generations(tutor, now)
    app.dependency_overrides[generations_dependency] = lambda: generations
    try:
        yield
    finally:
        app.dependency_overrides.pop(generations_dependency, None)


def _tutor_with(monkeypatch, **keys: str | None):
    """A `Tutor` built as `deployed.py` builds one, with only these keys set."""
    import llms.providers.anthropic as anthropic
    import llms.providers.google as google
    import llms.providers.openai as openai
    import llms.providers.openrouter as openrouter
    from llms.tutor.llm import Tutor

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
    assert only_openai.offered_models == ("gpt-5.6-terra",)

    two = _tutor_with(monkeypatch, OPENAI_API_KEY="k", CLAUDE_API_KEY="k")
    assert two.model == "claude-sonnet-5"
    assert set(two.offered_models) == {"claude-sonnet-5", "gpt-5.6-terra"}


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
