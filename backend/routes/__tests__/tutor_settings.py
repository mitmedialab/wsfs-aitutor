"""The tutor's settings through the routes (`routes/tutor_settings.py`):

- a workspace load tells the page the settings it needs, as resolved now;
- the model is the course's: a student may not name another, on load or
  when asking, and staff may;
- staff set a course's settings, and an activity's, and a model the server
  does not offer is refused.
- the tutor answers the course's own people (and platform admins), not a
  visitor a guest link let in, and a workspace load says so: that visitor's
  page has no tutor, and its layout is the one without;
- what the chat says is the activity's settings', over the course's, over
  the defaults.

A stand-in catalog of models keeps the names the test's own.
"""

from __future__ import annotations

from uuid import uuid4

import pytest
from fastapi import status

import routes.admin.course as admin_course
import routes.admin.activity as admin_activity
import routes.tutor_settings as tutor_settings
from conftest import TestClient, TestSession
from database.models.course import CHAT_DESCRIPTION, CHAT_PLACEHOLDER, CHAT_TITLE, Course, TutorConfig
from database.models.course_activity import CourseActivity, WorkspaceConfig
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import models as tutor_models
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from utils.base58 import encode_uuid


class _Catalog:
    model = "plain"
    offered = ("plain", "deep")

    def thinking(self, model: str | None = None) -> tuple[str, ...]:
        return {"plain": ("off", "low", "medium", "high"), "deep": ("low", "high")}.get(model or self.model, ())

    def level(self, model: str | None = None) -> str | None:
        return {"plain": "medium", "deep": "high"}.get(model or self.model)


@pytest.fixture
def catalog(monkeypatch: pytest.MonkeyPatch) -> _Catalog:
    """The server offering `plain` and `deep`, everywhere settings are read."""
    one = _Catalog()
    monkeypatch.setattr(tutor_settings, "TUTOR", one)
    monkeypatch.setattr(admin_course, "TUTOR", one)
    monkeypatch.setattr(admin_activity, "TUTOR", one)
    return one


async def _sitting(session: TestSession):
    await tables(session)
    await create_tables_for_models(session, *tutor_models.TABLES)
    course, event, _ = await a_course(session)
    student, students = await someone(session, (course, "student"))
    staff, instructors = await someone(session, (course, "instructor"))
    return course, event, student, students, staff, instructors


async def test_a_workspace_load_says_how_the_tutor_is_set_up_now(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    course, event, _, students, _, _ = await _sitting(test_session)
    activity = encode_uuid(event.id)

    async def loaded() -> dict:
        response = await test_client.get(
            "/workspace/default", headers=students, params={"slug_or_activity_id": activity}
        )
        assert response.status_code == status.HTTP_200_OK, response.text
        return response.json()

    first = await loaded()
    assert (first["model"], first["thinking"]) == ("plain", ["off", "low", "medium", "high"])
    assert (first["tutor_changes"], first["tutor_notes"]) == ("offer_or_apply", True)

    row = await test_session.get(Course, course.id)
    assert row is not None
    row.tutor_config = TutorConfig(changes="offer", notes=False, model="deep", thinking=["high"])
    await test_session.commit()
    again = await loaded()
    assert (again["model"], again["thinking"]) == ("deep", ["high"])
    assert (again["tutor_changes"], again["tutor_notes"]) == ("offer", False)


async def test_a_student_may_not_name_another_model_and_staff_may(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    course, event, student, students, staff, instructors = await _sitting(test_session)
    activity = encode_uuid(event.id)

    refused = await test_client.get(
        "/workspace/default", headers=students, params={"slug_or_activity_id": activity, "model": "deep"}
    )
    assert refused.status_code == status.HTTP_403_FORBIDDEN, refused.text
    assert "answers with plain" in refused.text
    # Refused before anything was made.
    assert (await test_session.exec(Workspace.__table__.select().where(Workspace.user_id == student.id))).all() == []  # type: ignore[attr-defined]

    unknown = await test_client.get(
        "/workspace/default", headers=students, params={"slug_or_activity_id": activity, "model": "nope"}
    )
    assert unknown.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY, unknown.text

    tried = await test_client.get(
        "/workspace/default", headers=instructors, params={"slug_or_activity_id": activity, "model": "deep"}
    )
    assert tried.status_code == status.HTTP_200_OK, tried.text
    assert (tried.json()["model"], tried.json()["thinking"]) == ("deep", ["low", "high"])


async def test_asking_with_another_model_is_refused_for_a_student_before_anything_is_written(
    test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    from llms.tutor.__tests__.routes import _answering, _tutor_with

    course, event, student, students, _, _ = await _sitting(test_session)
    work = await work_of(test_session, student, event)
    with _answering(_tutor_with(monkeypatch, CLAUDE_API_KEY="k", GEMINI_API_KEY="k")):
        at = f"/wsfs/workspaces/{work.id}"
        response = await test_client.post(
            f"{at}/chat",
            headers=students,
            json={"message": str(uuid4()), "text": "hello?", "model": "gemini-3.8-flash"},
        )
        assert response.status_code == status.HTTP_403_FORBIDDEN, response.text
        transcript = await test_client.get(f"{at}/chat", headers=students)
        assert transcript.json()["turns"] == []


async def test_staff_set_a_courses_tutor_settings_and_students_may_not(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    course, _, _, students, _, instructors = await _sitting(test_session)
    course_id = encode_uuid(course.id)

    schema = (await test_client.get("/admin/course/tutor-config/schema")).json()
    assert [choice["enum"][0] for choice in schema["properties"]["model"]["oneOf"]] == [None, "plain", "deep"]
    assert [choice["enum"][0] for choice in schema["properties"]["changes"]["oneOf"]] == [
        None,
        "never",
        "offer",
        "offer_or_apply",
    ]
    # Told to staff, in their words: not the class's docstring.
    assert schema["title"] == "Tutor settings for the course"
    assert "TUTOR.md" in schema["description"] and "`" not in schema["description"]

    unset = await test_client.get("/admin/course/tutor-config", headers=instructors, params={"course_id": course_id})
    assert unset.status_code == status.HTTP_200_OK, unset.text
    assert unset.json() == TutorConfig().model_dump()

    config = {"changes": "never", "notes": False, "runs_code": None, "model": "deep", "thinking": ["high", "low"]}
    saved = await test_client.post(
        "/admin/course/tutor-config", headers=instructors, json={"course_id": course_id, "config": config}
    )
    assert saved.status_code == status.HTTP_200_OK, saved.text
    assert saved.json() == {
        **config,
        "thinking": ["low", "high"],
        "instructions": None,
        "chat_title": None,
        "chat_description": None,
        "chat_placeholder": None,
    }
    read = await test_client.get("/admin/course/tutor-config", headers=instructors, params={"course_id": course_id})
    assert read.json() == saved.json()

    not_theirs = await test_client.post(
        "/admin/course/tutor-config", headers=students, json={"course_id": course_id, "config": config}
    )
    assert not_theirs.status_code == status.HTTP_403_FORBIDDEN, not_theirs.text
    unknown = await test_client.post(
        "/admin/course/tutor-config",
        headers=instructors,
        json={"course_id": course_id, "config": {**config, "model": "nope"}},
    )
    assert unknown.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY, unknown.text


async def test_an_activitys_tutor_settings_are_saved_with_its_others_and_checked(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    _, event, _, _, _, instructors = await _sitting(test_session)
    activity = encode_uuid(event.id)

    schema = (await test_client.get("/admin/workspace/config/schema")).json()
    model = schema["$defs"]["TutorConfig"]["properties"]["model"]
    assert [choice["enum"][0] for choice in model["oneOf"]] == [None, "plain", "deep"]
    assert schema["title"] == "Workspace settings for the activity"
    assert schema["properties"]["tutor_enabled"]["title"] == "The tutor answers"

    saved = await test_client.post(
        "/admin/workspace/config",
        headers=instructors,
        json={"activity_id": activity, "config": {"tutor": {"changes": "offer", "runs_code": False}}},
    )
    assert saved.status_code == status.HTTP_200_OK, saved.text
    assert saved.json()["tutor"]["changes"] == "offer" and saved.json()["tutor"]["runs_code"] is False

    unknown = await test_client.post(
        "/admin/workspace/config",
        headers=instructors,
        json={"activity_id": activity, "config": {"tutor": {"model": "nope"}}},
    )
    assert unknown.status_code == status.HTTP_422_UNPROCESSABLE_ENTITY, unknown.text


async def test_somebody_outside_the_course_is_not_answered_and_its_people_are(
    test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    """A guest link lets a visitor into a student's work, and the course's own
    people are the only ones the tutor answers: the visitor hears why, and no
    model is asked (its key here is not a real one)."""
    from llms.tutor.__tests__.routes import _answering, _tutor_with

    course, event, student, _, staff, _ = await _sitting(test_session)
    row = await test_session.get(CourseActivity, event.id)
    assert row is not None
    row.workspace_config = WorkspaceConfig(guest_links=True)
    await test_session.commit()
    work = await work_of(test_session, student, event)
    visitor, visitors = await someone(test_session)
    await WorkspaceSubscription(user_id=visitor.id, workspace_id=work.id, by_guest_link=True).create(test_session)
    admin, _ = await someone(test_session, platform_admin=True)
    settings = await tutor_settings.tutor_settings_of(test_session, work.id)
    assert settings is not None

    with _answering(_tutor_with(monkeypatch, CLAUDE_API_KEY="k")):
        at = f"/wsfs/workspaces/{work.id}"
        asked = await test_client.post(
            f"{at}/chat", headers=visitors, json={"message": str(uuid4()), "text": "hello?"}
        )
        assert asked.status_code == status.HTTP_200_OK, asked.text
        heard = await test_client.get(
            f"{at}/chat/stream", params={"token": asked.json()["token"]}, headers=visitors
        )
        assert tutor_settings.NOT_A_MEMBER in heard.text

    assert not await tutor_settings.answers(test_session, visitor.id, settings)
    for one in (student, staff, admin):
        assert await tutor_settings.answers(test_session, one.id, settings)


async def test_a_load_says_whether_the_tutor_is_there_for_whoever_opened_it(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    """The course's own people, staff and platform admins have the tutor; a
    guest link's visitor from outside the course, with an account or none,
    does not, and is shown the layout without it: the tutor alone is
    everything, and one file beside it is that file alone. Staff opening the
    student's work see all of it."""
    from routes.__tests__.guest_links import a_guest, made, redeem

    course, event, student, students, staff, instructors = await _sitting(test_session)
    work = await work_of(test_session, student, event)
    _, admins = await someone(test_session, platform_admin=True)
    _, visitors = await someone(test_session)  # enrolled nowhere
    activity = encode_uuid(event.id)

    async def laid_out(layout: str, layout_file: str | None = None) -> None:
        row = await test_session.get(CourseActivity, event.id)
        assert row is not None
        row.workspace_config = WorkspaceConfig(guest_links=True, layout=layout, layout_file=layout_file)  # type: ignore[arg-type]
        await test_session.commit()

    await laid_out("chat")
    secret = await made(test_client, students, work)  # shares the work, too
    assert (await redeem(test_client, secret, visitors)).status_code == status.HTTP_200_OK
    test_client.cookies.clear()
    try:
        _, _, guests = await a_guest(test_client, secret)
    finally:
        test_client.cookies.clear()

    async def opened(headers: dict[str, str]) -> tuple[bool, str, str | None]:
        own = headers is students
        response = await test_client.get(
            "/workspace/default" if own else "/workspace/default/owner",
            headers=headers,
            params={"slug_or_activity_id": activity, **({} if own else {"owner": encode_uuid(student.id)})},
        )
        assert response.status_code == status.HTTP_200_OK, response.text
        body = response.json()
        return body["tutor"], body["layout"], body["layout_file"]

    # Staff and platform admins opening the student's work came to see it,
    # so they get the whole of it whatever the layout.
    reviewers = (instructors, admins)
    outsiders = (visitors, guests)
    assert await opened(students) == (True, "chat", None)
    for one in reviewers:
        assert await opened(one) == (True, "full", None)
    for one in outsiders:
        assert await opened(one) == (False, "full", None)

    await laid_out("file_and_chat", "/activity/main.py")
    assert await opened(students) == (True, "file_and_chat", "main.py")
    for one in reviewers:
        assert await opened(one) == (True, "full", "main.py")
    for one in outsiders:
        assert await opened(one) == (False, "file", "main.py")

    await laid_out("full")
    for one in (students, *reviewers):
        assert await opened(one) == (True, "full", None)
    for one in outsiders:
        assert await opened(one) == (False, "full", None)


async def test_what_the_chat_says_is_the_activitys_over_the_courses_over_the_default(
    test_session: TestSession, test_client: TestClient, catalog: _Catalog
):
    """Set in `/course/settings.json` and `/activity/settings.json`, field by
    field: one the activity leaves unset is the course's, and one neither
    sets is the default. Set empty, it is empty."""
    from routes import settings_files
    from routes.__tests__.settings_files import _changed

    course, event, _, students, staff, _ = await _sitting(test_session)
    activity = encode_uuid(event.id)

    async def said() -> tuple[str, str, str]:
        response = await test_client.get(
            "/workspace/default", headers=students, params={"slug_or_activity_id": activity}
        )
        assert response.status_code == status.HTTP_200_OK, response.text
        body = response.json()
        return body["chat_title"], body["chat_description"], body["chat_placeholder"]

    assert await said() == (CHAT_TITLE, CHAT_DESCRIPTION, CHAT_PLACEHOLDER)

    course_files = await settings_files.ensure("course", course.id, staff.id)
    await _changed(course_files, staff.id, tutor={"chat_title": "Ask Ada", "chat_placeholder": "Type here"})
    assert await said() == ("Ask Ada", CHAT_DESCRIPTION, "Type here")

    activity_files = await settings_files.ensure("activity", event.id, staff.id)
    await _changed(
        activity_files, staff.id, tutor={"answers": True, "chat_title": "Ask about lab 2", "chat_description": ""}
    )
    assert await said() == ("Ask about lab 2", "", "Type here")

    # The course's own files have only the course's.
    settings = await tutor_settings.tutor_settings(test_session, Workspace(kind="course", name="", course_id=course.id))
    assert (settings.chat_title, settings.chat_description) == ("Ask Ada", CHAT_DESCRIPTION)

    # The form says what each is, to staff, with its default.
    for schema in (settings_files.course_schema(), settings_files.activity_schema()):
        fields = {
            name: one["properties"][name]
            for one in schema["$defs"].values()
            for name in tutor_settings.TEXTS
            if name in one.get("properties", {})
        }
        assert fields["chat_title"]["title"] == "Empty chat's title"
        assert CHAT_TITLE in fields["chat_title"]["description"]
        assert CHAT_PLACEHOLDER in fields["chat_placeholder"]["description"]
