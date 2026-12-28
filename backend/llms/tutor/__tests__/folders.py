"""The tutor's other folders: `/course`, `/activity`, `/tutor`, `/memory`, `/activities` (`mounts.py`).

- which folders a question has, by where it is asked and who asks;
- the read tools read them beside the workspace, by their whole path;
- another activity's folders are read only when asked for;
- the tutor writes, changes and deletes only in its own two, made on its
  first write, and edits that come at once both land;
- a progress file changed in place keeps its history, and the tutor reads it;
- a run is sent every folder and a copy of the student's files, and what it
  writes in /tutor and /memory is kept;
- the listing that goes with each question;
- a question asked through the route, with the vendor faked: the prompt says
  what the folders are, and the tutor's progress file lands.

Files in the course's folder are placed as staff would place them, in
process; the student's own through `place` as well. Every name and text here
is made up for the test.
"""

from __future__ import annotations

import asyncio
from base64 import b64decode
import json
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event
from sqlmodel import col, select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_activity import CourseActivity
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from llms.tutor import kept, mounts
from llms.tutor import workspace as workspace_kit
from llms.tutor import models as tutor_models
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from routes.dependencies import authorize_workspace_access
from utils.time import now
from wsfs import main as wsfs
from wsfs.__tests__.stand_in_host import StandInHost, open_document, put_together, text_of
from wsfs.models import Origin, TextContent
from wsfs.backend import get_backend

README = "# Data structures, fall\n\nBe kind, be curious. Office hours are on Tuesdays.\n"
SKILL = (
    "---\nname: hints\ndescription: How to give a hint without giving the answer away.\n---\n\n"
    "# Hints\n\nAsk what they tried first.\n"
)
SYLLABUS = "Week 1: lists\nWeek 2: stacks and queues\n"
MAIN = "def average(xs):\n    return sum(xs) / len(xs)\n"


class _Here:
    """A course with an open activity, a student with work in it, its staff,
    and the course's own files."""

    course: Course
    event: CourseActivity
    later: CourseActivity
    student: User
    student_header: dict[str, str]
    staff: User
    work: Workspace
    course_files: UUID

    @classmethod
    async def create(cls, session: TestSession) -> "_Here":
        await tables(session)
        from database.sqlmodel_utils.management import create_tables_for_models

        await create_tables_for_models(session, *tutor_models.TABLES)
        here = cls()
        here.course, here.event, here.later = await a_course(session)
        here.student, here.student_header = await someone(session, (here.course, "student"))
        here.staff, _ = await someone(session, (here.course, "instructor"))
        here.work = await work_of(session, here.student, here.event)
        here.course_files = await filesystems.ensure_workspace(session, "course", course_id=here.course.id)
        await wsfs.place(
            workspace=here.course_files,
            files={"README.md": README, "skills/hints/SKILL.md": SKILL, "syllabus.md": SYLLABUS},
            user=here.staff.id,
        )
        await wsfs.place(workspace=here.work.id, files={"main.py": MAIN}, user=here.student.id)
        return here

    async def prepare_question(self, session: TestSession, asker: User | None = None, workspace: UUID | None = None):
        """A question's view and writer, as `routes.ask` builds them."""
        asker = asker or self.student
        workspace = workspace or self.work.id
        folders = await mounts.mounts_for(session, asker.id, workspace)
        backend = get_backend()
        view = workspace_kit.TutorView(
            backend=backend,
            workspace_id=workspace,
            user_id=asker.id,
            workspace_snapshot_id=None,
            authorize=authorize_workspace_access,
            folders=folders,
            author_label=mounts.author_label(backend.database.session, asker.id, workspace, folders),
        )
        return view, mounts.FolderWriter(view=view, mounts=folders, asker=asker.id)


async def _text(view: workspace_kit.TutorView, path: str) -> str | None:
    """What a file in one of the folders holds now, read afresh."""
    view.reload("/" + path.split("/")[1])
    file = (await view.folder_files()).get(path)
    return None if file is None else await view.text(file)


# -- which folders --------------------------------------------------------------------------


async def test_the_folders_a_question_has_follow_where_it_is_asked_and_who_asks(test_session: TestSession):
    here = await _Here.create(test_session)

    folders = await mounts.mounts_for(test_session, here.student.id, here.work.id)
    assert [(m.at, m.writable) for m in folders if not m.lazy] == [
        ("/course", False),
        ("/activity", False),
        ("/tutor", True),
        ("/memory", True),
    ]
    by = {m.at: m for m in folders}
    assert by["/course"].workspace == here.course_files
    # Nobody has made these yet: they read as empty until the first write.
    assert (by["/activity"].workspace, by["/tutor"].workspace, by["/memory"].workspace) == (None, None, None)
    assert by["/tutor"].scope == {"for_workspace_id": here.work.id, "user_id": here.student.id}
    assert by["/memory"].scope == {"course_id": here.course.id, "user_id": here.student.id}

    # Staff asking in the student's work have the STUDENT'S /tutor and
    # /memory, read only (`filesystems.learner`): see the staff test below.
    staffs = {m.at: m for m in await mounts.mounts_for(test_session, here.staff.id, here.work.id)}
    assert (staffs["/tutor"].scope, staffs["/tutor"].writable) == (by["/tutor"].scope, False)
    assert (staffs["/memory"].scope, staffs["/memory"].writable) == (by["/memory"].scope, False)

    # Asked in the course's own files: nothing beside them, nothing to write.
    assert await mounts.mounts_for(test_session, here.staff.id, here.course_files) == []
    activity = await filesystems.ensure_workspace(test_session, "activity", activity_id=here.event.id)
    assert [m.at for m in await mounts.mounts_for(test_session, here.staff.id, activity)] == ["/course"]

    # Only what the asker may open: an activity not released yet is not
    # theirs to read, so it is not their tutor's either.
    early = await work_of(test_session, here.student, here.later)
    assert "/activity" not in [m.at for m in await mounts.mounts_for(test_session, here.student.id, early.id)]


# -- reading --------------------------------------------------------------------------------


async def test_the_read_tools_read_the_folders_by_their_whole_path(test_session: TestSession):
    here = await _Here.create(test_session)
    view, _ = await here.prepare_question(test_session)
    tools = workspace_kit.server_tools(view)

    listing = (await tools["list_files"]({}))["text"]
    assert "main.py" in listing
    assert "/course -- the course's own files" in listing and "/course/skills/hints/SKILL.md" in listing
    assert "/tutor -- your own files" in listing and listing.count(": empty.") == 3

    read_result = await tools["read_file"]({"path": "/course/README.md"})
    assert read_result["ok"] and "Office hours are on Tuesdays." in read_result["text"]
    # Without its slash it is still the course's, since the student has none.
    assert (await tools["read_file"]({"path": "course/syllabus.md"}))["ok"]
    # A bare name is the student's own files only, never the course's.
    bare = await tools["read_file"]({"path": "README.md"})
    assert not bare["ok"] and "in the workspace" in bare["text"] and "main.py" in bare["text"]
    missing = await tools["read_file"]({"path": "/course/nope.md"})
    assert not missing["ok"] and "/course holds: /course/README.md" in missing["text"]
    empty = await tools["read_file"]({"path": "/tutor/progress.md"})
    assert not empty["ok"] and "/tutor is empty." in empty["text"]

    matches = (await tools["search_files"]({"pattern": "stacks"}))["text"]
    assert "/course/syllabus.md:2:" in matches


# -- writing --------------------------------------------------------------------------------


async def test_a_read_of_a_folder_is_had_again_though_the_file_has_since_gone(test_session: TestSession):
    """These folders are read as they are now, so by the time a student opens
    what the tutor read (`routes.read_tool_again`) the file may be another."""
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    long = "".join(f"- lesson {n}\n" for n in range(80))
    await writer.write_file({"path": "/tutor/plan.md", "content": long})
    asked = {"path": "/tutor/plan.md", "start_line": 5}
    read = await view.read_file(asked)
    await writer.write_file({"path": "/tutor/plan.md", "content": "rewritten\n"})

    later, _ = await here.prepare_question(test_session)
    head = read["text"].split("\n")[0]
    again = await later.read_file_again(asked, head, UUID(read["data"]["entry"]), UUID(read["data"]["version"]))
    assert again["ok"] and again["text"] == read["text"]


async def test_a_long_file_the_tutor_wrote_is_kept_as_the_version_it_made(test_session: TestSession):
    """Not in the call as well: an answer that wrote two versions of its plan
    keeps which is which, and later questions do not carry either."""
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    plans = [f"# Plan {n}\n" + "- one more step\n" * 60 for n in (1, 2)]
    calls = [{"path": "/tutor/plan.md", "content": plan} for plan in plans]
    written = [await writer.write_file(call) for call in calls]
    parts = await kept.keep(
        [
            {"type": "tool", "id": str(n), "name": "write_file", "input": call, "result": result}
            for n, (call, result) in enumerate(zip(calls, written))
        ],
        view.find_saved_text,
    )
    for part, plan in zip(parts, plans):
        assert part["input"] == {"path": "/tutor/plan.md"}
        data = part["result"]["data"]
        version = UUID(data["version"])
        assert (await view.texts_of(UUID(data["entry"]), [version]))[version] == plan


async def test_the_tutor_writes_its_own_folders_made_on_its_first_write(test_session: TestSession):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)

    write_result = await writer.write_file({"path": "/tutor/progress.md", "content": "- 12/17 (I saw) divides by len\n"})
    assert write_result["ok"] and write_result["text"] == "Wrote /tutor/progress.md (31 characters).", len("- 12/17 (I saw) divides by len\n")
    tutor_workspace = await filesystems.find(test_session, "tutor", for_workspace_id=here.work.id, user_id=here.student.id)
    assert tutor_workspace is not None and writer.mounts[2].workspace == tutor_workspace
    # The read tools see it at once.
    assert "divides by len" in (await workspace_kit.server_tools(view)["read_file"]({"path": "/tutor/progress.md"}))["text"]

    edit_result = await writer.edit_file({"path": "/tutor/progress.md", "old_text": "divides", "new_text": "always divides"})
    assert edit_result["ok"], edit_result
    assert await _text(view, "/tutor/progress.md") == "- 12/17 (I saw) always divides by len\n"

    await writer.write_file({"path": "/memory/progress.md", "content": "Likes worked examples (they said).\n"})
    memory = await filesystems.find(test_session, "memory", course_id=here.course.id, user_id=here.student.id)
    assert memory is not None
    assert await _text(view, "/memory/progress.md") == "Likes worked examples (they said).\n"


async def test_the_tutor_is_refused_what_it_may_not_write(test_session: TestSession, monkeypatch):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    await writer.write_file({"path": "/tutor/progress.md", "content": "a\na\nb\n"})

    async def refused(tool: str, **tool_input: Any) -> str:
        result = await getattr(writer, tool)(tool_input)
        assert result["ok"] is False, result
        return result["text"]

    assert "only under /tutor/ and /memory/" in await refused("write_file", path="/course/README.md", content="x")
    assert "only under /tutor/ and /memory/" in await refused("write_file", path="main.py", content="x")
    assert "can't be a path" in await refused("write_file", path="/tutor/../escape.md", content="x")
    assert "only under" in await refused("write_file", path="/tutor/", content="x")
    assert "at most 20,000" in await refused("write_file", path="/tutor/long.md", content="x" * 20_001)
    assert "2 times" in await refused("edit_file", path="/tutor/progress.md", old_text="a\n", new_text="c\n")
    assert "0 times" in await refused("edit_file", path="/tutor/progress.md", old_text="z", new_text="c")
    assert "no file /tutor/gone.md" in await refused("edit_file", path="/tutor/gone.md", old_text="a", new_text="b")
    assert "/tutor/gone.md was not deleted: nothing is at gone.md" in await refused("delete_file", path="/tutor/gone.md")
    assert "/memory is empty" in await refused("delete_file", path="/memory/progress.md")
    # None of that changed the note.
    assert await _text(view, "/tutor/progress.md") == "a\na\nb\n"

    # A folder holds so many files; rewriting one it holds is still fine.
    monkeypatch.setattr(mounts, "MOST_FILES", 2)
    assert (await writer.write_file({"path": "/tutor/check.py", "content": "print(1)\n"}))["ok"]
    assert "already holds 2 files" in await refused("write_file", path="/tutor/third.md", content="x")
    assert (await writer.write_file({"path": "/tutor/check.py", "content": "print(2)\n"}))["ok"]

    # Asked in the course's own files there is nothing to write.
    _, staffs = await here.prepare_question(test_session, here.staff, here.course_files)
    assert "nothing to write here" in (await staffs.write_file({"path": "/tutor/x.md", "content": "x"}))["text"]


async def test_a_note_somebody_has_open_is_written_all_the_same_while_the_documents_host_is_away(
    test_session: TestSession, documents_host: StandInHost
):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    written = await writer.write_file({"path": "/tutor/progress.md", "content": "- one\n"})
    note, tutors = UUID(written["data"]["entry"]), writer.mounts[2].workspace
    assert tutors is not None
    begun = await wsfs.open_document(tutors, note, here.student.id, get_backend())

    documents_host.is_away = True
    assert (await writer.write_file({"path": "/tutor/progress.md", "content": "- two\n"}))["ok"]
    assert await _text(view, "/tutor/progress.md") == "- two\n"
    # And it edits what it wrote, which nobody else has got yet.
    assert (await writer.edit_file({"path": "/tutor/progress.md", "old_text": "two", "new_text": "three"}))["ok"]
    assert await _text(view, "/tutor/progress.md") == "- three\n"

    # Whoever has it open gets it once the host is back.
    documents_host.is_away = False
    await documents_host.settle(f"{note}-{begun.document}")
    opened = await wsfs.open_document(tutors, note, here.student.id, get_backend())
    assert text_of(open_document(*map(b64decode, opened.updates))) == "- three\n"


async def test_a_change_offered_in_a_folder_is_answered_before_the_student_sees_it(test_session: TestSession):
    """The browser would show `/tutor/check.py` as a new file of the
    student's own, `tutor/check.py`, and the tutor would go on to run a file
    that was never written."""
    here = await _Here.create(test_session)
    _, writer = await here.prepare_question(test_session)

    async def answer(path: str) -> str:
        prepared = await writer.prepare_change({"path": path, "content": "x"})
        assert "input" not in prepared and prepared["result"]["ok"] is False, prepared
        return prepared["result"]["text"]

    assert "Write it yourself with write_file or edit_file" in await answer("/tutor/check.py")
    assert "Write it yourself" in await answer("/memory/progress.md")
    assert "/course is not the student's to change" in await answer("/course/README.md")

    # The student's own files, however the model writes the path.
    for path in ("main.py", "/main.py", "tutor/mine.py", "/tutorial.py"):
        assert await writer.prepare_change({"path": path}) == {"input": {"path": path}}


async def test_deleting_a_folder_takes_everything_in_it(test_session: TestSession):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    for name in ("checks/a.py", "checks/deeper/b.py", "progress.md"):
        assert (await writer.write_file({"path": f"/tutor/{name}", "content": "x = 1\n"}))["ok"]

    assert await writer.delete_file({"path": "/tutor/checks"}) == {"ok": True, "text": "Deleted /tutor/checks."}
    view.reload("/tutor")
    assert sorted(await view.folder_files()) == ["/course/README.md", "/course/skills/hints/SKILL.md", "/course/syllabus.md", "/tutor/progress.md"]


async def test_changes_that_come_at_once_all_land(test_session: TestSession):
    """`revise` reads and writes inside the workspace's controller, so no
    change is made to text another has already replaced."""
    here = await _Here.create(test_session)
    notes = await filesystems.ensure_workspace(test_session, "tutor", for_workspace_id=here.work.id, user_id=here.student.id)

    def appended(line: str):
        return lambda now: (now or "") + line + "\n"

    await asyncio.gather(
        *(wsfs.revise(workspace=notes, path="progress.md", edit=appended(f"line {i}"), user=here.student.id) for i in range(8))
    )
    view, _ = await here.prepare_question(test_session)
    lines = (await _text(view, "/tutor/progress.md") or "").splitlines()
    assert sorted(lines) == sorted(f"line {i}" for i in range(8))

    # A revision that raises writes nothing.
    def refusing(now: str | None) -> str:
        raise ValueError("not this")

    with pytest.raises(ValueError):
        await wsfs.revise(workspace=notes, path="progress.md", edit=refusing, user=here.student.id)
    assert len((await _text(view, "/tutor/progress.md") or "").splitlines()) == 8
    assert await wsfs.remove(workspace=notes, path="nowhere.md", user=here.student.id) == "nothing is at nowhere.md"


# -- running --------------------------------------------------------------------------------


async def test_a_run_is_sent_every_folder_and_a_copy_of_the_students_files(test_session: TestSession, monkeypatch):
    here = await _Here.create(test_session)
    _, writer = await here.prepare_question(test_session)

    assert "Write one first" in (await writer.prepare_run({"path": "main.py"}))["result"]["text"]
    assert "/tutor is empty" in (await writer.prepare_run({"path": "/tutor/check.py"}))["result"]["text"]

    check = "from main import average\nfrom helpers import cases\nprint([average(c) for c in cases])\n"
    await writer.write_file({"path": "/tutor/check.py", "content": check})
    await writer.write_file({"path": "/tutor/helpers.py", "content": "cases = [[1, 2], [3]]\n"})
    assert "/tutor holds: /tutor/check.py" in (await writer.prepare_run({"path": "/tutor/nope.py"}))["result"]["text"]

    preparation = await writer.prepare_run({"path": "/tutor/check.py"})
    assert preparation["finish"] == writer.finish_run
    assert preparation["input"] == {
        "path": "/tutor/check.py",
        "workspace": {"main.py": MAIN},
        "folders": {
            "/course": {"README.md": README, "skills/hints/SKILL.md": SKILL, "syllabus.md": SYLLABUS},
            "/activity": {},
            "/tutor": {"check.py": check, "helpers.py": "cases = [[1, 2], [3]]\n"},
            "/memory": {},
        },
        "writable": ["/tutor", "/memory"],
        "left_out_paths": [],
    }

    # Past the limit, what comes last is left out first -- the course's files,
    # then the student's largest -- and the run is told which, by whole path.
    # The tutor's own go first.
    await wsfs.place(workspace=here.work.id, files={"data.csv": "1,2\n" * 50}, user=here.student.id)
    _, writer = await here.prepare_question(test_session)
    monkeypatch.setattr(mounts, "MOST_BYTES_RUN_WITH", len(check) + 22 + len(MAIN))
    run_input = (await writer.prepare_run({"path": "/tutor/check.py"}))["input"]
    assert (sorted(run_input["folders"]["/tutor"]), sorted(run_input["workspace"]), sorted(run_input["left_out_paths"])) == (
        ["check.py", "helpers.py"],
        ["main.py"],
        ["/course/README.md", "/course/skills/hints/SKILL.md", "/course/syllabus.md", "data.csv"],
    )


async def test_what_a_run_writes_in_the_tutors_folders_is_kept_and_nothing_else(test_session: TestSession):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    await writer.write_file({"path": "/tutor/old.txt", "content": "gone soon\n"})

    result = await writer.finish_run(
        {
            "ok": True,
            "text": "Printed: 3.0",
            "data": {
                "written_files": {"/tutor/table.csv": "n,mean\n2,1.5\n", "/course/README.md": "defaced", "/memory/progress.md": "x\n"},
                "deleted_files": ["/tutor/old.txt"],
                "unkept_changes": ["main.py"],
            },
        }
    )

    assert result["ok"] is True
    text = result["text"]
    assert text.startswith("Printed: 3.0\nKept: wrote /memory/progress.md; wrote /tutor/table.csv; deleted /tutor/old.txt.")
    assert "You can write only under /tutor/ and /memory/" in text
    assert "not kept" in text and "main.py" in text
    # What is recorded names what was kept, not the text of it.
    assert result["data"] == {
        "unkept_changes": ["main.py"],
        "kept_changes": ["wrote /memory/progress.md", "wrote /tutor/table.csv", "deleted /tutor/old.txt"],
    }
    assert await _text(view, "/tutor/table.csv") == "n,mean\n2,1.5\n"
    assert await _text(view, "/tutor/old.txt") is None
    assert await _text(view, "/course/README.md") == README

    # A result with nothing to keep is left as it was.
    assert await writer.finish_run({"ok": False, "text": "boom"}) == {"ok": False, "text": "boom"}


# -- history --------------------------------------------------------------------------------


async def test_a_progress_file_changed_in_place_keeps_its_history_for_the_tutor_to_read(test_session: TestSession):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    tools = workspace_kit.server_tools(view)
    first = "2026-12-15\nStill shaky: empty lists (I saw)\n"
    await writer.write_file({"path": "/tutor/progress.md", "content": first})
    await writer.edit_file({"path": "/tutor/progress.md", "old_text": "2026-12-15", "new_text": "2026-12-17"})
    await writer.edit_file(
        {"path": "/tutor/progress.md", "old_text": "Still shaky: empty lists (I saw)", "new_text": "Can do: empty lists (I saw)"}
    )

    history = await tools["file_history"]({"path": "/tutor/progress.md"})
    assert history["ok"] and history["data"] == {"versions": 3}
    lines = history["text"].splitlines()
    assert lines[0] == "/tutor/progress.md: 3 versions, newest first."
    assert [line.split(":")[0] for line in lines[1:]] == ["version 3", "version 2", "version 1"]
    # In /tutor the student may only read, so their id there is their tutor's.
    assert all("by the tutor" in line for line in lines[1:])
    assert "the one this question sees" in lines[1]

    old = await tools["read_file"]({"path": "/tutor/progress.md", "version": 1})
    assert old["ok"] and "Still shaky: empty lists" in old["text"] and "version 1 of 3" in old["text"]
    now = await tools["read_file"]({"path": "/tutor/progress.md"})
    assert "Can do: empty lists" in now["text"]
    assert "its versions are 1 to 3" in (await tools["read_file"]({"path": "/tutor/progress.md", "version": 9}))["text"]
    page = await tools["file_history"]({"path": "/tutor/progress.md", "before_version": 2})
    assert page["text"].splitlines()[1:] and "version 1:" in page["text"] and "version 2:" not in page["text"]

    # The student's own file: saved by the student, then by staff.
    await wsfs.place(workspace=here.work.id, files={"main.py": MAIN + "# reviewed\n"}, user=here.staff.id)
    view, _ = await here.prepare_question(test_session)
    theirs = (await workspace_kit.server_tools(view)["file_history"]({"path": "main.py"}))["text"]
    assert "version 2:" in theirs and "by course staff" in theirs.splitlines()[1]
    assert "by the student" in theirs.splitlines()[2]

    # What the tutor wrote says so, and what a program did; and a version that
    # the documents' host put together is said to be nobody's.
    async with db.session() as session:
        origins = (await session.exec(select(TextContent.origin).order_by(col(TextContent.timestamp)))).all()
    assert origins.count(Origin.TUTOR) == 3 and origins[-1] is Origin.PROGRAM and None not in origins
    file = (await view.student_files()).files["main.py"]
    _ = await put_together(file.entry, MAIN + "# reviewed\n# typed at once\n")
    view, _ = await here.prepare_question(test_session)
    theirs = (await workspace_kit.server_tools(view)["file_history"]({"path": "main.py"}))["text"]
    assert "version 3:" in theirs and f"by {workspace_kit.MERGED}," in theirs.splitlines()[1]
    assert "by course staff" in theirs.splitlines()[2]


# -- other activities ---------------------------------------------------------------------


async def test_another_activitys_folders_are_read_only_when_asked_for(test_session: TestSession):
    from datetime import timedelta

    from database.models.course_activity import ActivitySlug
    from utils.time import now

    here = await _Here.create(test_session)
    earlier = await CourseActivity(
        name="Week 0: setup", course_id=here.course.id, released_at=now() - timedelta(days=9)
    ).create(test_session)
    await ActivitySlug(activity_id=earlier.id, slug="week-0").create(test_session)
    work = await work_of(test_session, here.student, earlier)
    await wsfs.place(workspace=work.id, files={"hello.py": "print('hi')\n"}, user=here.student.id)
    notes = await filesystems.ensure_workspace(test_session, "tutor", for_workspace_id=work.id, user_id=here.student.id)
    await wsfs.place(workspace=notes, files={"progress.md": "Can do: print (I saw)\n"}, user=here.student.id)

    view, writer = await here.prepare_question(test_session)
    lazy = [m.at for m in view.folders if m.lazy]  # pyright: ignore[reportAttributeAccessIssue]
    # The activity whose date hasn't come isn't the student's to read.
    assert lazy == ["/activities/week-0/work", "/activities/week-0/activity", "/activities/week-0/tutor"]

    # Nothing of it is read until a tool asks.
    assert not any(path.startswith("/activities") for path in await view.folder_files())
    listing = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
    assert "/activities -- their other activities in this course" in listing
    assert "  week-0 -- “Week 0: setup”: their work, your files" in listing
    assert "hello.py" not in listing

    tools = workspace_kit.server_tools(view)
    everything = (await tools["list_files"]({}))["text"]
    assert "/activities -- the student's other activities" in everything and "hello.py" not in everything
    folders = (await tools["list_files"]({"path": "/activities"}))["text"]
    assert "/activities/week-0/work  -- their work in “Week 0: setup”" in folders
    one = (await tools["list_files"]({"path": "/activities/week-0"}))["text"]
    assert "/activities/week-0/work/hello.py" in one and "/activities/week-0/tutor/progress.md" in one
    read_result = await tools["read_file"]({"path": "/activities/week-0/tutor/progress.md"})
    assert read_result["ok"] and "Can do: print" in read_result["text"]
    matches = (await tools["search_files"]({"pattern": "print", "path_glob": "/activities/week-0/*"}))["text"]
    assert "/activities/week-0/work/hello.py:1:" in matches

    refusal = await writer.write_file({"path": "/activities/week-0/tutor/progress.md", "content": "x"})
    assert not refusal["ok"] and "only under /tutor/ and /memory/" in refusal["text"]

    # Staff asking in the student's work see the student's activities as
    # staff may: the unreleased one too, the student's notes in each, and
    # the student's work only where staff are in it. Asking in this one,
    # they joined it.
    await WorkspaceSubscription(user_id=here.staff.id, workspace_id=here.work.id).create(test_session)
    staff_view, _ = await here.prepare_question(test_session, here.staff)
    staff_lazy = {m.at.split("/")[2] for m in staff_view.folders if m.lazy}  # pyright: ignore[reportAttributeAccessIssue]
    assert "week-0" in staff_lazy and len(staff_lazy) == 2
    week_0 = [m for m in staff_view.folders if m.at.startswith("/activities/week-0/")]  # pyright: ignore[reportAttributeAccessIssue]
    assert [m.at for m in week_0] == ["/activities/week-0/activity", "/activities/week-0/tutor"]
    staff_tools = workspace_kit.server_tools(staff_view)
    staff_read = await staff_tools["read_file"]({"path": "/activities/week-0/tutor/progress.md"})
    assert staff_read["ok"] and "Can do: print" in staff_read["text"], staff_read
    assert not (await staff_tools["read_file"]({"path": "/activities/week-0/work/hello.py"}))["ok"]

    # Shared and joined, it is theirs to read, and their tutor's.
    work.shared = True
    test_session.add(work)
    await test_session.commit()
    await WorkspaceSubscription(user_id=here.staff.id, workspace_id=work.id).create(test_session)
    joined_view, _ = await here.prepare_question(test_session, here.staff)
    assert "/activities/week-0/work" in [m.at for m in joined_view.folders]  # pyright: ignore[reportAttributeAccessIssue]


async def test_staff_asking_in_a_students_work_read_the_students_notes_and_write_none(test_session: TestSession):
    here = await _Here.create(test_session)
    await WorkspaceSubscription(user_id=here.staff.id, workspace_id=here.work.id).create(test_session)
    student_view, student_writer = await here.prepare_question(test_session)
    assert (await student_writer.write_file({"path": "/tutor/progress.md", "content": "Working on: averages (I saw)\n"}))["ok"]

    view, writer = await here.prepare_question(test_session, here.staff)
    # The writer's mounts are the view's folders, as the `Mount`s they are.
    by = {m.at: m for m in writer.mounts}
    assert by["/tutor"].scope == {"for_workspace_id": here.work.id, "user_id": here.student.id}
    assert by["/tutor"].workspace is not None and not by["/tutor"].writable
    assert mounts.learner_of(writer.mounts, here.staff.id) == here.student.id

    # The tutor reads the student's progress, and is told whom it answers.
    listing = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
    assert "Working on: averages" in listing
    assert "You are answering COURSE STAFF" in listing
    assert mounts.NOTES_REMINDER not in listing, "there is nobody's learning to note"
    assert "COURSE STAFF" not in await mounts.listing(student_view, student_view.folders)  # pyright: ignore[reportArgumentType]

    # It writes none of it, and says why.
    refusal = await writer.write_file({"path": "/tutor/progress.md", "content": "The instructor asked about loops.\n"})
    assert not refusal["ok"] and "answering course staff" in refusal["text"]
    refusal = await writer.edit_file({"path": "/memory/progress.md", "old_text": "a", "new_text": "b"})
    assert not refusal["ok"]
    assert await _text(view, "/tutor/progress.md") == "Working on: averages (I saw)\n"
    # Nothing of the staff member's own was made.
    own = await filesystems.find(test_session, "memory", course_id=here.course.id, user_id=here.staff.id)
    assert own is None

    # Who saved what, as the tutor is told: the student is the student.
    label = mounts.author_label(get_backend().database.session, here.staff.id, here.work.id, view.folders)  # pyright: ignore[reportArgumentType]
    assert await label(here.work.id, here.student.id) == "the student"
    assert await label(here.work.id, here.staff.id) == "course staff (asking you now)"
    assert await label(by["/tutor"].workspace, here.student.id) == "the tutor (you, or this student's tutor in another conversation)"


# -- the listing ----------------------------------------------------------------------------


async def test_the_listing_writes_out_the_readmes_and_notes_and_describes_the_rest(
    test_session: TestSession, monkeypatch
):
    here = await _Here.create(test_session)
    view, writer = await here.prepare_question(test_session)
    await writer.write_file({"path": "/tutor/progress.md", "content": "- (I saw) divides by len\n"})
    view, _ = await here.prepare_question(test_session)

    listing = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
    assert listing.splitlines()[0] == "[Your other folders, as this question was asked.]"
    view.asked_at = datetime(2026, 12, 17, 9, 30, tzinfo=timezone.utc)
    dated_listing = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
    assert dated_listing.splitlines()[0] == "[Your other folders, as this question was asked on 2026-12-17.]"
    assert "    | Be kind, be curious. Office hours are on Tuesdays." in listing
    assert "  skills/hints/SKILL.md (" in listing and "-- How to give a hint without giving the answer away." in listing
    assert "  syllabus.md (" in listing and "-- Week 1: lists" in listing
    assert "    | - (I saw) divides by len" in listing
    assert "/activity -- this activity's own files, from its staff (read only): empty" in listing
    assert "/memory -- what every tutor" in listing and listing.splitlines()[-2].endswith(": empty")
    assert listing.splitlines()[-1] == mounts.NOTES_REMINDER

    # Past the budget, a README is described like everything else.
    monkeypatch.setattr(mounts, "FOLDER_TEXT_BUDGET", 10)
    short = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
    assert "    |" not in short and "README.md (" in short and "-- Data structures, fall" in short


async def test_a_question_asks_the_database_no_more_in_a_course_with_more_in_it(test_session: TestSession):
    """Which folders there are, and what the files in them say they are, go
    with every question. Asked about an activity and a file at a time, a
    term's worth took a hundred statements."""
    here = await _Here.create(test_session)
    engine = get_backend().database.engine.sync_engine
    statements: list[str] = []
    asking = ContextVar("asking", default=False)

    def count(connection: Any, cursor: Any, statement: str, *rest: Any) -> None:
        if asking.get():  # not what a write set going in the background
            statements.append(statement)

    async def statements_for_a_question() -> int:
        # Not the first since the files changed, which leaves their texts in
        # memory for everybody's next.
        view, _ = await here.prepare_question(test_session)
        await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
        statements.clear()
        event.listen(engine, "before_cursor_execute", count)
        token = asking.set(True)
        try:
            view, _ = await here.prepare_question(test_session)
            listing = await mounts.listing(view, view.folders)  # pyright: ignore[reportArgumentType]
        finally:
            asking.reset(token)
            event.remove(engine, "before_cursor_execute", count)
        assert listing.count("“Earlier") == activities and listing.count("a note on") == files
        return len(statements)

    async def add(more_activities: int, more_files: int) -> None:
        for _ in range(more_activities):
            activity = await CourseActivity(
                name=f"Earlier {uuid4().hex}", course_id=here.course.id, released_at=now() - timedelta(days=9)
            ).create(test_session)
            await work_of(test_session, here.student, activity)
        await wsfs.place(
            workspace=here.course_files,
            files={f"notes/{uuid4().hex}.md": "a note on lists\n" for _ in range(more_files)},
            user=here.staff.id,
        )

    activities, files = 1, 1
    await add(1, 1)
    few = await statements_for_a_question()
    activities, files = 12, 9
    await add(11, 8)
    assert await statements_for_a_question() == few, statements


@pytest.mark.parametrize(
    ("text", "description"),
    [
        (SKILL, "How to give a hint without giving the answer away."),
        ("---\nname: x\n---\n\n# Title here\n", "Title here"),
        ('---\ndescription: "quoted"\n---\nbody\n', "quoted"),
        ("\n\n  first words  \nsecond\n", "first words"),
        ("", "(empty)"),
        ("y" * 200, "y" * 159 + "…"),
    ],
)
def test_a_file_is_described_by_what_it_says_it_is(text: str, description: str):
    assert mounts.describe_file(text) == description


# -- a question, through the route ----------------------------------------------------------


async def test_a_question_carries_the_folders_and_the_tutors_note_lands(
    test_session: TestSession, test_client: TestClient, monkeypatch
):
    from uuid import uuid4

    from llms.providers import anthropic
    from llms.providers.__tests__ import anthropic_tools
    from llms.providers.__tests__.anthropic_tools import delta, event, started
    from llms.providers.__tests__.fakes import Vendor, install
    from llms.providers.anthropic import AnthropicProvider
    from llms.tutor.__tests__.routes import _answer_with  # pyright: ignore[reportPrivateUsage]
    from llms.tutor.llm import Tutor
    here = await _Here.create(test_session)
    header = here.student_header
    note = "- (I saw) average([]) divides by zero; they had not met empty lists\n"
    writes = [
        started(),
        event(
            type="content_block_start",
            index=0,
            content_block={"type": "tool_use", "id": "toolu_w", "name": "write_file", "input": {}},
        ),
        delta(0, type="input_json_delta", partial_json=json.dumps({"path": "/tutor/progress.md", "content": note})),
        event(type="content_block_stop", index=0),
        event(type="message_delta", delta={"stop_reason": "tool_use", "stop_sequence": None}, usage={"output_tokens": 9}),
        event(type="message_stop"),
    ]
    install(monkeypatch, anthropic, vendor := Vendor(writes, anthropic_tools.ANSWER))

    with _answer_with(Tutor(model=anthropic_tools.MODEL, providers=(AnthropicProvider(),), fallback=None)):
        at = f"/wsfs/workspaces/{here.work.id}"
        response = await test_client.post(
            f"{at}/chat", headers=header, json={"message_id": str(uuid4()), "text": "why does it crash?"}
        )
        assert response.status_code == 200, response.text
        stream_response = await test_client.get(f"{at}/chat/stream", params={"token": response.json()["token"]}, headers=header)
        assert stream_response.status_code == 200

    first = json.dumps(vendor.requests[0])
    assert json.dumps(mounts.FOLDERS_SYSTEM)[1:60] in first
    assert "[Your other folders, as this question was asked on " in first
    assert "Office hours are on Tuesdays." in first
    assert {tool["name"] for tool in vendor.requests[0]["tools"]} >= {"write_file", "edit_file", "delete_file", "run_file"}
    assert "Wrote /tutor/progress.md" in json.dumps(vendor.requests[1])

    view, _ = await here.prepare_question(test_session)
    assert await _text(view, "/tutor/progress.md") == note
