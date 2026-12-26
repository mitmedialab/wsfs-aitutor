"""What the tutor is told about where the student works (`surroundings.py`):
said with every question whatever the settings. That the page people read and
the Python kernel agree with it is checked where both can be read, in
`frontend/src/routes/app/platform/Page.svelte`."""

from __future__ import annotations

import re

from conftest import TestSession
from database.models.course import TutorConfig
from llms.tutor import surroundings
from llms.tutor import tutor as tutoring
from llms.tutor.__tests__.briefing import _brief, _set, _systems
from llms.tutor.__tests__.folders import _Here

NEED_ONLY_AN_IMPORT = ("numpy", "pandas", "scipy", "scikit-learn", "matplotlib", "sympy", "pytest")
NOT_HERE = ("flask", "torch", "tensorflow", "tkinter", "turtle", "pygame", "threads", "subprocess")


async def test_every_question_says_where_the_student_works_whatever_is_switched_off(test_session: TestSession):
    """The one hint of it used to be in `run_python`'s description, so a
    course whose tutor runs no code had a tutor that sent students to a
    terminal."""
    here = await _Here.create(test_session)
    assert _systems(await _brief(test_session, here))[:2] == [tutoring.SYSTEM, surroundings.SYSTEM]
    await _set(test_session, here, course=TutorConfig(changes="never", notes=False, runs_code=False))
    assert _systems(await _brief(test_session, here))[:2] == [tutoring.SYSTEM, surroundings.SYSTEM]


def test_it_names_what_students_meet():
    for name in (*NEED_ONLY_AN_IMPORT, *NOT_HERE, "try/catch", "32 bits", "include_str!", "micropip", "`.md`"):
        assert name in surroundings.SYSTEM, name


def test_it_names_no_tool_since_a_question_may_not_have_it():
    assert not re.search(r"\b(propose_edit|create_file|edit_document|run_python|run_file|show_graph)\b", surroundings.SYSTEM)

