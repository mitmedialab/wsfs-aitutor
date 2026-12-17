"""The tutor's other folders: `/course`, `/activity`, `/tutor`, `/memory` (`mounts.py`).

- which folders a question has, by where it is asked and who asks;
- the read tools read them beside the workspace, by their whole path;
- the tutor writes, changes and deletes only in its own two, made on its
  first write, and edits that come at once both land;
- a run is sent the tutor's files and a copy of the student's;
- the listing that goes with each question;
- a question asked through the route, with the vendor faked: the prompt says
  what the folders are, and the tutor's note lands.

Files in the course's folder are placed as staff would place them, in
process; the student's own through `place` as well. Every name and text here
is made up for the test.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

import pytest

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_event import CourseEvent
from database.models.user import User
from database.models.workspace import Workspace
from llms.tutor import code_tutor, mounts
from llms.tutor import models as tutor_models
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from routes.dependencies import authorize_workspace_access
from wsfs import main as wsfs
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
    event: CourseEvent
    later: CourseEvent
    student: User
    student_header: dict[str, str]
    staff: User
    work: Workspace
    course_files: UUID

    @classmethod
    async def made(cls, session: TestSession) -> "_Here":
        await tables(session)
        from database.sqlmodel_utils.management import create_tables_for_models

        await create_tables_for_models(session, *tutor_models.TABLES)
        here = cls()
        here.course, here.event, here.later = await a_course(session)
        here.student, here.student_header = await someone(session, (here.course, "student"))
        here.staff, _ = await someone(session, (here.course, "instructor"))
        here.work = await work_of(session, here.student, here.event)
        here.course_files = await filesystems.made(session, "course", course_id=here.course.id)
        await wsfs.place(
            workspace=here.course_files,
            files={"README.md": README, "skills/hints/SKILL.md": SKILL, "syllabus.md": SYLLABUS},
            user=here.staff.id,
            warm=False,
        )
        await wsfs.place(workspace=here.work.id, files={"main.py": MAIN}, user=here.student.id, warm=False)
        return here

    async def asked(self, session: TestSession, asker: User | None = None, workspace: UUID | None = None):
        """A question's view and desk, as `routes.ask` builds them."""
        asker = asker or self.student
        workspace = workspace or self.work.id
        mounted = await mounts.mounts_for(session, asker.id, workspace)
        looking = code_tutor.Looking(
            backend=get_backend(),
            workspace_id=workspace,
            user_id=asker.id,
            snapshot=None,
            authorize=authorize_workspace_access,
            mounted=mounted,
        )
        return looking, mounts.Desk(looking=looking, mounts=mounted, asker=asker.id)


async def _text(looking: code_tutor.Looking, path: str) -> str | None:
    """What a file in one of the folders holds now, read afresh."""
    looking.forget("/" + path.split("/")[1])
    file = (await looking.elsewhere()).get(path)
    return None if file is None else await looking.text(file)


# -- which folders --------------------------------------------------------------------------


async def test_the_folders_a_question_has_follow_where_it_is_asked_and_who_asks(test_session: TestSession):
    here = await _Here.made(test_session)

    mounted = await mounts.mounts_for(test_session, here.student.id, here.work.id)
    assert [(m.at, m.writable) for m in mounted] == [
        ("/course", False),
        ("/activity", False),
        ("/tutor", True),
        ("/memory", True),
    ]
    by = {m.at: m for m in mounted}
    assert by["/course"].workspace == here.course_files
    # Nobody has made these yet: they read as empty until the first write.
    assert (by["/activity"].workspace, by["/tutor"].workspace, by["/memory"].workspace) == (None, None, None)
    assert by["/tutor"].scope == {"for_workspace_id": here.work.id, "user_id": here.student.id}
    assert by["/memory"].scope == {"course_id": here.course.id, "user_id": here.student.id}

    # Staff asking in the student's work have their OWN /tutor and /memory,
    # as they have their own conversation there.
    staffs = {m.at: m for m in await mounts.mounts_for(test_session, here.staff.id, here.work.id)}
    assert staffs["/tutor"].scope["user_id"] == here.staff.id

    # Asked in the course's own files: nothing beside them, nothing to write.
    assert await mounts.mounts_for(test_session, here.staff.id, here.course_files) == []
    activity = await filesystems.made(test_session, "activity", course_event_id=here.event.id)
    assert [m.at for m in await mounts.mounts_for(test_session, here.staff.id, activity)] == ["/course"]

    # Only what the asker may open: an activity whose date hasn't come is not
    # theirs to read, so it is not their tutor's either.
    early = await work_of(test_session, here.student, here.later)
    assert "/activity" not in [m.at for m in await mounts.mounts_for(test_session, here.student.id, early.id)]


# -- reading --------------------------------------------------------------------------------


async def test_the_read_tools_read_the_folders_by_their_whole_path(test_session: TestSession):
    here = await _Here.made(test_session)
    looking, _ = await here.asked(test_session)
    tools = code_tutor.server_tools(looking)

    listed = (await tools["list_files"]({}))["text"]
    assert "main.py" in listed
    assert "/course -- the course's own files" in listed and "/course/skills/hints/SKILL.md" in listed
    assert "/tutor -- your own files" in listed and listed.count(": empty.") == 3

    read = await tools["read_file"]({"path": "/course/README.md"})
    assert read["ok"] and "Office hours are on Tuesdays." in read["text"]
    # Without its slash it is still the course's, since the student has none.
    assert (await tools["read_file"]({"path": "course/syllabus.md"}))["ok"]
    # A bare name is the student's own files only, never the course's.
    bare = await tools["read_file"]({"path": "README.md"})
    assert not bare["ok"] and "in the workspace" in bare["text"] and "main.py" in bare["text"]
    missing = await tools["read_file"]({"path": "/course/nope.md"})
    assert not missing["ok"] and "/course holds: /course/README.md" in missing["text"]
    empty = await tools["read_file"]({"path": "/tutor/notes.md"})
    assert not empty["ok"] and "/tutor is empty." in empty["text"]

    found = (await tools["search_files"]({"pattern": "stacks"}))["text"]
    assert "/course/syllabus.md:2:" in found


# -- writing --------------------------------------------------------------------------------


async def test_the_tutor_writes_its_own_folders_made_on_its_first_write(test_session: TestSession):
    here = await _Here.made(test_session)
    looking, desk = await here.asked(test_session)

    wrote = await desk.write_file({"path": "/tutor/notes.md", "content": "- 12/17 (I saw) divides by len\n"})
    assert wrote == {"ok": True, "text": "Wrote /tutor/notes.md (31 characters)."}, len("- 12/17 (I saw) divides by len\n")
    made = await filesystems.find(test_session, "tutor", for_workspace_id=here.work.id, user_id=here.student.id)
    assert made is not None and desk.mounts[2].workspace == made
    # The read tools see it at once.
    assert "divides by len" in (await code_tutor.server_tools(looking)["read_file"]({"path": "/tutor/notes.md"}))["text"]

    changed = await desk.edit_file({"path": "/tutor/notes.md", "old_text": "divides", "new_text": "always divides"})
    assert changed["ok"], changed
    assert await _text(looking, "/tutor/notes.md") == "- 12/17 (I saw) always divides by len\n"

    await desk.write_file({"path": "/memory/README.md", "content": "Likes worked examples (they said).\n"})
    memory = await filesystems.find(test_session, "memory", course_id=here.course.id, user_id=here.student.id)
    assert memory is not None
    assert await _text(looking, "/memory/README.md") == "Likes worked examples (they said).\n"


async def test_the_tutor_is_refused_what_it_may_not_write(test_session: TestSession, monkeypatch):
    here = await _Here.made(test_session)
    looking, desk = await here.asked(test_session)
    await desk.write_file({"path": "/tutor/notes.md", "content": "a\na\nb\n"})

    async def refused(tool: str, **given: Any) -> str:
        result = await getattr(desk, tool)(given)
        assert result["ok"] is False, result
        return result["text"]

    assert "only under /tutor/ and /memory/" in await refused("write_file", path="/course/README.md", content="x")
    assert "only under /tutor/ and /memory/" in await refused("write_file", path="main.py", content="x")
    assert "can't be a path" in await refused("write_file", path="/tutor/../escape.md", content="x")
    assert "only under" in await refused("write_file", path="/tutor/", content="x")
    assert "at most 20,000" in await refused("write_file", path="/tutor/long.md", content="x" * 20_001)
    assert "2 times" in await refused("edit_file", path="/tutor/notes.md", old_text="a\n", new_text="c\n")
    assert "0 times" in await refused("edit_file", path="/tutor/notes.md", old_text="z", new_text="c")
    assert "no file /tutor/gone.md" in await refused("edit_file", path="/tutor/gone.md", old_text="a", new_text="b")
    assert "/tutor/gone.md was not deleted: nothing is at gone.md" in await refused("delete_file", path="/tutor/gone.md")
    assert "/memory is empty" in await refused("delete_file", path="/memory/README.md")
    # None of that changed the note.
    assert await _text(looking, "/tutor/notes.md") == "a\na\nb\n"

    # A folder holds so many files; rewriting one it holds is still fine.
    monkeypatch.setattr(mounts, "MOST_FILES", 2)
    assert (await desk.write_file({"path": "/tutor/check.py", "content": "print(1)\n"}))["ok"]
    assert "already holds 2 files" in await refused("write_file", path="/tutor/third.md", content="x")
    assert (await desk.write_file({"path": "/tutor/check.py", "content": "print(2)\n"}))["ok"]

    # Asked in the course's own files there is nothing to write.
    _, staffs = await here.asked(test_session, here.staff, here.course_files)
    assert "nothing to write here" in (await staffs.write_file({"path": "/tutor/x.md", "content": "x"}))["text"]


async def test_deleting_a_folder_takes_everything_in_it(test_session: TestSession):
    here = await _Here.made(test_session)
    looking, desk = await here.asked(test_session)
    for name in ("checks/a.py", "checks/deeper/b.py", "notes.md"):
        assert (await desk.write_file({"path": f"/tutor/{name}", "content": "x = 1\n"}))["ok"]

    assert await desk.delete_file({"path": "/tutor/checks"}) == {"ok": True, "text": "Deleted /tutor/checks."}
    looking.forget("/tutor")
    assert sorted(await looking.elsewhere()) == ["/course/README.md", "/course/skills/hints/SKILL.md", "/course/syllabus.md", "/tutor/notes.md"]


async def test_changes_that_come_at_once_all_land(test_session: TestSession):
    """`revise` reads and writes inside the workspace's controller, so no
    change is made to text another has already replaced."""
    here = await _Here.made(test_session)
    notes = await filesystems.made(test_session, "tutor", for_workspace_id=here.work.id, user_id=here.student.id)

    def appended(line: str):
        return lambda now: (now or "") + line + "\n"

    await asyncio.gather(
        *(wsfs.revise(workspace=notes, path="notes.md", revised=appended(f"line {i}"), user=here.student.id) for i in range(8))
    )
    looking, _ = await here.asked(test_session)
    lines = (await _text(looking, "/tutor/notes.md") or "").splitlines()
    assert sorted(lines) == sorted(f"line {i}" for i in range(8))

    # A revision that raises writes nothing.
    def refusing(now: str | None) -> str:
        raise ValueError("not this")

    with pytest.raises(ValueError):
        await wsfs.revise(workspace=notes, path="notes.md", revised=refusing, user=here.student.id)
    assert len((await _text(looking, "/tutor/notes.md") or "").splitlines()) == 8
    assert await wsfs.remove(workspace=notes, path="nowhere.md", user=here.student.id) == "nothing is at nowhere.md"


# -- running --------------------------------------------------------------------------------


async def test_a_run_is_sent_the_tutors_files_and_a_copy_of_the_students(test_session: TestSession, monkeypatch):
    here = await _Here.made(test_session)
    _, desk = await here.asked(test_session)

    assert "Write one first" in (await desk.prepare_run({"path": "main.py"}))["result"]["text"]
    assert "/tutor is empty" in (await desk.prepare_run({"path": "/tutor/check.py"}))["result"]["text"]

    check = "from main import average\nfrom helpers import cases\nprint([average(c) for c in cases])\n"
    await desk.write_file({"path": "/tutor/check.py", "content": check})
    await desk.write_file({"path": "/tutor/helpers.py", "content": "cases = [[1, 2], [3]]\n"})
    assert "/tutor holds: /tutor/check.py" in (await desk.prepare_run({"path": "/tutor/nope.py"}))["result"]["text"]

    prepared = await desk.prepare_run({"path": "/tutor/check.py"})
    assert prepared == {
        "input": {
            "path": "/tutor/check.py",
            "file": "check.py",
            "files": {"check.py": check, "helpers.py": "cases = [[1, 2], [3]]\n"},
            "workspace": {"main.py": MAIN},
            "left_out": [],
        }
    }

    # Past the limit, the student's largest files are left out first and
    # the run is told which; the tutor's own go first.
    await wsfs.place(workspace=here.work.id, files={"data.csv": "1,2\n" * 50}, user=here.student.id, warm=False)
    _, desk = await here.asked(test_session)
    monkeypatch.setattr(mounts, "MOST_BYTES_RUN_WITH", len(check) + 22 + len(MAIN))
    prepared = (await desk.prepare_run({"path": "/tutor/check.py"}))["input"]
    assert (sorted(prepared["files"]), sorted(prepared["workspace"]), prepared["left_out"]) == (
        ["check.py", "helpers.py"],
        ["main.py"],
        ["data.csv"],
    )


# -- the listing ----------------------------------------------------------------------------


async def test_the_listing_writes_out_the_readmes_and_notes_and_describes_the_rest(
    test_session: TestSession, monkeypatch
):
    here = await _Here.made(test_session)
    looking, desk = await here.asked(test_session)
    await desk.write_file({"path": "/tutor/notes.md", "content": "- (I saw) divides by len\n"})
    looking, _ = await here.asked(test_session)

    listed = await mounts.listing(looking, looking.mounted)  # pyright: ignore[reportArgumentType]
    assert listed.splitlines()[0] == "[Your other folders, as this question was asked.]"
    looking.asked = datetime(2026, 12, 17, 9, 30, tzinfo=timezone.utc)
    dated = await mounts.listing(looking, looking.mounted)  # pyright: ignore[reportArgumentType]
    assert dated.splitlines()[0] == "[Your other folders, as this question was asked on 2026-12-17.]"
    assert "    | Be kind, be curious. Office hours are on Tuesdays." in listed
    assert "  skills/hints/SKILL.md (" in listed and "-- How to give a hint without giving the answer away." in listed
    assert "  syllabus.md (" in listed and "-- Week 1: lists" in listed
    assert "    | - (I saw) divides by len" in listed
    assert "/activity -- this activity's own files, from its staff (read only): empty" in listed
    assert "/memory -- notes every tutor" in listed and listed.rstrip().endswith(": empty")

    # Past the budget, a README is described like everything else.
    monkeypatch.setattr(mounts, "WRITTEN_OUT_WITH_A_QUESTION", 10)
    short = await mounts.listing(looking, looking.mounted)  # pyright: ignore[reportArgumentType]
    assert "    |" not in short and "README.md (" in short and "-- Data structures, fall" in short


@pytest.mark.parametrize(
    ("text", "described"),
    [
        (SKILL, "How to give a hint without giving the answer away."),
        ("---\nname: x\n---\n\n# Title here\n", "Title here"),
        ('---\ndescription: "quoted"\n---\nbody\n', "quoted"),
        ("\n\n  first words  \nsecond\n", "first words"),
        ("", "(empty)"),
        ("y" * 200, "y" * 159 + "…"),
    ],
)
def test_a_file_is_described_by_what_it_says_it_is(text: str, described: str):
    assert mounts.described(text) == described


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
    from llms.tutor.__tests__.routes import _answering  # pyright: ignore[reportPrivateUsage]
    from llms.tutor.llm import Tutor
    here = await _Here.made(test_session)
    header = here.student_header
    note = "- (I saw) average([]) divides by zero; they had not met empty lists\n"
    writes = [
        started(),
        event(
            type="content_block_start",
            index=0,
            content_block={"type": "tool_use", "id": "toolu_w", "name": "write_file", "input": {}},
        ),
        delta(0, type="input_json_delta", partial_json=json.dumps({"path": "/tutor/notes.md", "content": note})),
        event(type="content_block_stop", index=0),
        event(type="message_delta", delta={"stop_reason": "tool_use", "stop_sequence": None}, usage={"output_tokens": 9}),
        event(type="message_stop"),
    ]
    install(monkeypatch, anthropic, vendor := Vendor(writes, anthropic_tools.ANSWER))

    with _answering(Tutor(model=anthropic_tools.MODEL, providers=(AnthropicProvider(),), fallback=None)):
        at = f"/wsfs/workspaces/{here.work.id}"
        asked = await test_client.post(
            f"{at}/chat", headers=header, json={"message": str(uuid4()), "text": "why does it crash?"}
        )
        assert asked.status_code == 200, asked.text
        heard = await test_client.get(f"{at}/chat/stream", params={"token": asked.json()["token"]}, headers=header)
        assert heard.status_code == 200

    first = json.dumps(vendor.requests[0])
    assert json.dumps(mounts.FOLDERS_SYSTEM)[1:60] in first
    assert "[Your other folders, as this question was asked on " in first
    assert "Office hours are on Tuesdays." in first
    assert {tool["name"] for tool in vendor.requests[0]["tools"]} >= {"write_file", "edit_file", "delete_file", "run_file"}
    assert "Wrote /tutor/notes.md" in json.dumps(vendor.requests[1])

    looking, _ = await here.asked(test_session)
    assert await _text(looking, "/tutor/notes.md") == note
