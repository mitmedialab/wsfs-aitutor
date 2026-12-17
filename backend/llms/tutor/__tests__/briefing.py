"""The one tutor (`briefing.py`) and how its course sets it up
(`routes/tutor_settings.py`).

- settings: the activity's over the course's over the default, with a
  model's levels narrowed to those offered;
- the kits a question gets, by what is open and by the settings;
- how to teach: the course's TUTOR.md or the default, then the activity's
  TUTOR.md or its description, then where it is asked and who asks.

A stand-in catalogue of models (`_Catalogue`) keeps model names and levels
the test's own. Every name and text here is made up for the test.
"""

from __future__ import annotations

from uuid import uuid4

from conftest import TestSession
from database.models.course import Course, TutorConfig
from database.models.course_event import CourseEvent, WorkspaceConfig
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from llms.tutor import board, briefing, document, mounts, scratch
from llms.tutor import tutor as tutoring
from llms.tutor import workspace as workspace_kit
from llms.tutor.__tests__.folders import _Here
from llms.tutor.contract import Asking, BoardShown, DocumentShown
from routes import filesystems
from routes.__tests__.filesystems import someone, work_of
from routes.tutor_settings import TutorSettings, level_for, merged, offered_levels, tutor_settings
from wsfs import main as wsfs
from wsfs.backend import get_backend


class _Catalogue:
    """Two models: `plain`, the default, with every level, and `deep`, with
    only two."""

    model = "plain"
    offered = ("plain", "deep")

    def thinking(self, model: str | None = None) -> tuple[str, ...]:
        return {"plain": ("off", "low", "medium", "high"), "deep": ("low", "high")}.get(model or self.model, ())

    def level(self, model: str | None = None) -> str | None:
        return {"plain": "medium", "deep": "high"}.get(model or self.model)


CATALOGUE = _Catalogue()
READS = ["list_files", "read_file", "search_files", "file_history", "read_run_output", "show_lines"]


async def _set(session: TestSession, here: _Here, course: TutorConfig | None = None, activity: TutorConfig | None = None):
    """The course's and the activity's tutor settings, stored."""
    if course is not None:
        row = await session.get(Course, here.course.id)
        assert row is not None
        row.tutor_config = course
    if activity is not None:
        event = await session.get(CourseEvent, here.event.id)
        assert event is not None
        event.workspace_config = WorkspaceConfig(tutor=activity)
    await session.commit()


async def _settings(session: TestSession, workspace: Workspace) -> TutorSettings:
    return await tutor_settings(session, workspace, CATALOGUE)


async def _briefed(session: TestSession, here: _Here, asker=None, workspace: Workspace | None = None, **shown):
    """The briefing for one question, as the route builds it."""
    asker = asker or here.student
    workspace = workspace or here.work
    conversation = [
        tutoring.Said(role="system", text=tutoring.SYSTEM),
        tutoring.Said(role="user", text="Why does it crash?"),
    ]
    request = Asking(message=uuid4(), text="Why does it crash?", **shown)
    settings = await _settings(session, workspace)
    return await briefing.briefing_for(get_backend(), conversation, request, asker.id, workspace.id, settings)


def _systems(briefed: briefing.Briefing) -> list[str]:
    return [one.text for one in briefed.conversation if one.role == "system"]


def _names(briefed: briefing.Briefing) -> list[str]:
    return [tool.name for tool in briefed.tools]


# -- settings ----------------------------------------------------------------------


def test_a_later_setting_holds_over_an_earlier_and_unset_falls_through():
    resolved = merged(
        TutorConfig(changes="offer_or_apply", notes=True, runs_code=True),
        TutorConfig(changes="offer", thinking=["low"]),
        TutorConfig(notes=False),
        None,
    )
    assert (resolved.changes, resolved.notes, resolved.runs_code, resolved.thinking) == ("offer", False, True, ["low"])


def test_levels_offered_are_those_configured_that_the_model_has():
    assert offered_levels("deep", ["off", "high"], CATALOGUE) == ("high",)
    # None of them is one of its own: every level it has, rather than none.
    assert offered_levels("deep", ["off"], CATALOGUE) == ("low", "high")
    assert offered_levels("plain", [], CATALOGUE) == ("off", "low", "medium", "high")


def test_a_question_naming_no_level_gets_the_models_own_or_the_nearest_offered():
    def settings(*levels: str) -> TutorSettings:
        return TutorSettings(True, "offer", True, True, "plain", levels, None, None)

    assert level_for(settings("off", "low", "medium", "high"), "plain", None, CATALOGUE) == "medium"
    assert level_for(settings("off", "high"), "plain", None, CATALOGUE) == "high"
    assert level_for(settings("off", "low"), "plain", None, CATALOGUE) == "low"
    assert level_for(settings("off", "high"), "plain", "off", CATALOGUE) == "off"


async def test_unset_everywhere_is_the_default(test_session: TestSession):
    here = await _Here.made(test_session)
    settings = await _settings(test_session, here.work)
    assert (settings.enabled, settings.changes, settings.notes, settings.runs_code) == (True, "offer_or_apply", True, True)
    assert (settings.model, settings.thinking) == ("plain", ("off", "low", "medium", "high"))
    assert (settings.course_id, settings.course_event_id) == (here.course.id, here.event.id)


async def test_the_activitys_settings_hold_over_the_courses(test_session: TestSession):
    here = await _Here.made(test_session)
    await _set(
        test_session,
        here,
        course=TutorConfig(changes="offer", notes=False, model="deep", thinking=["off", "high"]),
        activity=TutorConfig(notes=True, runs_code=False),
    )
    settings = await _settings(test_session, here.work)
    assert (settings.changes, settings.notes, settings.runs_code) == ("offer", True, False)
    assert (settings.model, settings.thinking) == ("deep", ("high",))

    # The course's files belong to no activity: the course's settings alone.
    course_files = await test_session.get(Workspace, here.course_files)
    assert course_files is not None
    in_course_files = await _settings(test_session, course_files)
    assert (in_course_files.notes, in_course_files.runs_code, in_course_files.course_event_id) == (False, True, None)


async def test_a_model_the_server_no_longer_offers_is_the_servers_own(test_session: TestSession):
    here = await _Here.made(test_session)
    await _set(test_session, here, course=TutorConfig(model="retired"))
    assert (await _settings(test_session, here.work)).model == "plain"


# -- the kits ------------------------------------------------------------------------


async def test_by_default_a_question_has_every_kit_and_is_taught_hint_first(test_session: TestSession):
    here = await _Here.made(test_session)
    briefed = await _briefed(test_session, here)

    assert _names(briefed) == [
        *(tool.name for tool in workspace_kit.TOOLS),
        "run_python",
        *(tool.name for tool in mounts.TOOLS),
    ]
    systems = _systems(briefed)
    # What every tutor is comes first, then the kits, what it may change, and
    # how to teach -- the narrower later.
    assert systems == [
        tutoring.SYSTEM,
        workspace_kit.kit(True).system,
        scratch.SYSTEM,
        mounts.kit(True, True).system,
        briefing.CHANGES["offer_or_apply"],
        briefing.DEFAULT_TEACHING,
    ]
    assert set(briefed.server) <= set(_names(briefed))
    assert set(briefed.preparers) == {"run_file"}
    assert "/tutor" in briefed.conversation[-1].text


async def test_a_course_that_turns_things_off_takes_their_tools_away(test_session: TestSession):
    here = await _Here.made(test_session)
    await _set(test_session, here, course=TutorConfig(changes="never", notes=False, runs_code=False))
    briefed = await _briefed(test_session, here)

    assert _names(briefed) == READS
    systems = _systems(briefed)
    assert briefing.CHANGES["never"] in systems
    assert not any(mounts.NOTES_SYSTEM in text or "propose_edit" in text for text in systems)
    assert set(briefed.server) <= set(READS) and briefed.preparers == {}
    # No notes: no /tutor or /memory among the folders.
    listing = briefed.conversation[-1].text
    assert "/course" in listing and "/tutor --" not in listing and "/memory --" not in listing


async def test_offer_only_keeps_the_change_tools_and_says_every_change_is_a_card(test_session: TestSession):
    here = await _Here.made(test_session)
    await _set(test_session, here, activity=TutorConfig(changes="offer"))
    briefed = await _briefed(test_session, here)
    assert {"propose_edit", "create_file"} <= set(_names(briefed))
    assert briefing.CHANGES["offer"] in _systems(briefed)


async def test_what_is_open_brings_its_kit_first_and_the_settings_still_hold(test_session: TestSession):
    here = await _Here.made(test_session)
    on_board = await _briefed(test_session, here, board=BoardShown(path="sketch.tldr", summary={"items": []}))
    assert _names(on_board)[:6] == ["show_graph", "view_board", *board.CHANGE_TOOLS]
    assert _systems(on_board)[1] == board.kit(True).system
    assert "show_graph" in on_board.server
    assert "The student has the whiteboard `sketch.tldr` open." in on_board.conversation[-1].text

    await _set(test_session, here, course=TutorConfig(changes="never"))
    looking = await _briefed(test_session, here, board=BoardShown(path="sketch.tldr", summary={"items": []}))
    assert _names(looking)[:3] == ["show_graph", "view_board", "list_files"]
    with_document = await _briefed(
        test_session,
        here,
        document=DocumentShown(entry=uuid4(), path="cells.cards", format="cards", text="{}", description="Deck"),
    )
    assert _names(with_document)[:2] == ["view_document", "list_files"]
    assert _systems(with_document)[1] == document.kit(False).system


async def test_no_kit_says_how_to_teach_or_what_the_subject_is():
    for kit in (board.kit(True), document.kit(True), workspace_kit.kit(True), scratch.KIT, mounts.kit(True, True)):
        assert "calculus" not in kit.system and "answer key" not in kit.system
        assert "Be a tutor" not in kit.system and "Keep chat replies short" not in kit.system
    assert "coding workspace" not in tutoring.SYSTEM and "Be direct" not in tutoring.SYSTEM


# -- how to teach ------------------------------------------------------------------


async def test_the_courses_then_the_activitys_instructions_are_said_last(test_session: TestSession):
    here = await _Here.made(test_session)
    await wsfs.place(
        workspace=here.course_files, files={"TUTOR.md": "Answer in haiku.\n"}, user=here.staff.id, warm=False
    )
    event = await test_session.get(CourseEvent, here.event.id)
    assert event is not None
    event.description = "Week one: go gently."
    await test_session.commit()

    systems = _systems(await _briefed(test_session, here))
    assert briefing.DEFAULT_TEACHING not in systems
    course_said, activity_said = systems[-2:]
    assert course_said.startswith("THE COURSE'S INSTRUCTIONS") and "Answer in haiku." in course_said
    assert activity_said.startswith("THIS ACTIVITY'S INSTRUCTIONS, from its staff (its description)")
    assert "Week one: go gently." in activity_said

    # The activity's own TUTOR.md, once there is one, instead of its description.
    activity_files = await filesystems.made(test_session, "activity", course_event_id=here.event.id)
    await wsfs.place(
        workspace=activity_files, files={"TUTOR.md": "Ask about loops first.\n"}, user=here.staff.id, warm=False
    )
    systems = _systems(await _briefed(test_session, here))
    assert systems[-1].startswith("THIS ACTIVITY'S INSTRUCTIONS, from its staff (/activity/TUTOR.md)")
    assert "Ask about loops first." in systems[-1]
    assert not any("go gently" in text for text in systems)


async def test_someone_who_may_not_open_the_courses_files_is_not_taught_by_them(test_session: TestSession):
    """A guest -- in the work by a guest link, enrolled nowhere -- is taught
    by the default: not the course's or the activity's TUTOR.md, which they
    may not open, nor the description, which they are not sent."""
    here = await _Here.made(test_session)
    await wsfs.place(
        workspace=here.course_files, files={"TUTOR.md": "Made-up course rule.\n"}, user=here.staff.id, warm=False
    )
    activity_files = await filesystems.made(test_session, "activity", course_event_id=here.event.id)
    await wsfs.place(
        workspace=activity_files, files={"TUTOR.md": "Made-up activity rule.\n"}, user=here.staff.id, warm=False
    )
    guest, _ = await someone(test_session)
    await WorkspaceSubscription(user_id=guest.id, workspace_id=here.work.id).create(test_session)

    systems = _systems(await _briefed(test_session, here, asker=guest))
    assert systems[-1] == briefing.DEFAULT_TEACHING
    assert not any("Made-up" in text for text in systems)

    # The description too, with no TUTOR.md of the activity's in front of it.
    await wsfs.place(workspace=activity_files, files={"TUTOR.md": ""}, user=here.staff.id, warm=False)
    event = await test_session.get(CourseEvent, here.event.id)
    assert event is not None
    event.description = "Made-up description."
    await test_session.commit()
    systems = _systems(await _briefed(test_session, here, asker=guest))
    assert systems[-1] == briefing.DEFAULT_TEACHING
    student_systems = _systems(await _briefed(test_session, here))
    assert "Made-up description." in student_systems[-1]


async def test_a_long_tutor_md_is_cut_and_says_so(test_session: TestSession):
    here = await _Here.made(test_session)
    await wsfs.place(
        workspace=here.course_files,
        files={"TUTOR.md": "x" * (briefing.MOST_INSTRUCTIONS + 500)},
        user=here.staff.id,
        warm=False,
    )
    [course_said] = [text for text in _systems(await _briefed(test_session, here)) if "COURSE'S INSTRUCTIONS" in text]
    assert "x" * briefing.MOST_INSTRUCTIONS in course_said and "x" * (briefing.MOST_INSTRUCTIONS + 1) not in course_said
    assert "(cut" in course_said


async def test_staff_are_answered_as_staff_except_in_their_own_work(test_session: TestSession):
    here = await _Here.made(test_session)
    assert briefing.STAFF_ASKING not in _systems(await _briefed(test_session, here))

    # About a student's work, and in the course's own files: as staff.
    await mounts_subscribed(test_session, here)
    assert _systems(await _briefed(test_session, here, asker=here.staff))[-1] == briefing.STAFF_ASKING
    course_files = await test_session.get(Workspace, here.course_files)
    in_files = _systems(await _briefed(test_session, here, asker=here.staff, workspace=course_files))
    assert in_files[-2] == f"WHERE THIS QUESTION IS ASKED: {filesystems.ABOUT['course']}"
    assert in_files[-1] == briefing.STAFF_ASKING

    # In their own work they are trying the tutor out, as a student would.
    own = await work_of(test_session, here.staff, here.event)
    assert briefing.STAFF_ASKING not in _systems(await _briefed(test_session, here, asker=here.staff, workspace=own))


async def mounts_subscribed(session: TestSession, here: _Here) -> None:
    """Staff in the student's work, as they are once they open it."""
    from database.models.workspace_subscription import WorkspaceSubscription

    await WorkspaceSubscription(user_id=here.staff.id, workspace_id=here.work.id).create(session)
