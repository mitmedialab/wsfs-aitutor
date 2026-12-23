"""Running a scenario end to end, through the tutor's own route.

For each scenario: a new course (its tutor settings from the scenario), an open
activity, a student enrolled in it, their work holding the scenario's files,
the course's and the activity's TUTOR.md, and any runs their terminal shows.
Then each message, in order:

  1. `POST /wsfs/workspaces/{id}/chat`, as the app sends it: the focused file
     on screen, its editor's region, its runs -- or, for a structured
     document (`Scenario.documents`), its kind, text, description and
     picture, as the document's editor sends them.
  2. The answer is followed as it is written (`Generation.follow`). A tool the
     server sends to the browser is carried out by `Browser` and its result
     posted to `POST .../chat/tools`, as `conversation.svelte.ts` does.
  3. Once it has ended, the `chat_answers` row the route wrote is read back:
     the trace is what was RECORDED, not what the harness thinks happened.
  4. Changes the browser made (Edits on) are saved, so the next question's
     snapshot has them; then the checks and the judge.

The tutor is whatever `make_tutor` gives -- scripted, recorded or live -- inside
a `Meter`, which writes down every round's prompt by part.
"""

from __future__ import annotations

import asyncio
import hashlib
from dataclasses import dataclass, field
from typing import Any, Callable
from uuid import UUID, uuid4

from sqlmodel import col, select

from database.models.course import TutorConfig
from database.models.workspace import Workspace
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import kept
from llms.tutor import models as tutor_models
from llms.tutor import tutor as tutoring
from llms.tutor import workspace as workspace_kit
from llms.tutor import prefill
from llms.tutor.limits import Limits
from llms.tutor.routes import generations_dependency, prefill_dependency
from routes import filesystems
from routes.dependencies import authorize_workspace_access
from utils.time import now
from wsfs import main as wsfs
from wsfs.backend import get_backend
from wsfs.models import Execution, WorkspaceHead, WorkspaceSnapshot

from . import reading
from .browser import Browser
from .checks import TurnTrace, run_checks
from .judge import Judge, NoJudge
from .models import Meter
from .scenario import Document, Run, Scenario


@dataclass
class ScenarioResult:
    scenario: Scenario
    model: str
    turns: list[TurnTrace] = field(default_factory=list)
    checks: list[list[dict[str, Any]]] = field(default_factory=list)

    @property
    def passed(self) -> bool:
        return all(one["passed"] for turn in self.checks for one in turn)

    def failed(self) -> list[tuple[int, str, str]]:
        return [(i, one["check"], one["detail"]) for i, turn in enumerate(self.checks) for one in turn if not one["passed"]]


@dataclass
class _Seeded:
    work: UUID
    student: UUID
    header: dict[str, str]
    staff: UUID


async def seed(session: Any, scenario: Scenario) -> _Seeded:
    """A course set up as the scenario says, and a student's work in it."""
    from routes.__tests__.filesystems import a_course, someone, tables, work_of

    await tables(session)
    await create_tables_for_models(session, *tutor_models.TABLES)
    course, event, _ = await a_course(session)
    course.tutor_config = TutorConfig(**scenario.settings) if scenario.settings else None
    session.add(course)
    await session.commit()
    student, header = await someone(session, (course, "student"))
    staff, _ = await someone(session, (course, "instructor"))
    work = await work_of(session, student, event)
    ids = (course.id, event.id, student.id, staff.id, work.id)
    course_id, event_id, student_id, staff_id, work_id = ids
    if scenario.course_tutor_md:
        holder = await filesystems.ensure_workspace(session, "course", course_id=course_id)
        await wsfs.place(workspace=holder, files={"TUTOR.md": scenario.course_tutor_md}, user=staff_id, warm=False)
    if scenario.activity_tutor_md:
        holder = await filesystems.ensure_workspace(session, "activity", activity_id=event_id)
        await wsfs.place(workspace=holder, files={"TUTOR.md": scenario.activity_tutor_md}, user=staff_id, warm=False)
    await wsfs.place(workspace=work_id, files=scenario.files, user=student_id, warm=False)
    return _Seeded(work=work_id, student=student_id, header=header, staff=staff_id)


async def _entries(work: UUID, student: UUID) -> dict[str, UUID]:
    view = workspace_kit.TutorView(
        backend=get_backend(), workspace_id=work, user_id=student, workspace_snapshot_id=None,
        authorize=authorize_workspace_access, folders=[],
    )
    return {path: file.entry for path, file in (await view.student_files()).files.items()}


async def _record_runs(session: Any, seeded: _Seeded, runs: tuple[Run, ...], entries: dict[str, UUID]) -> dict[str, list[UUID]]:
    by_file: dict[str, list[UUID]] = {}
    position = (
        await session.exec(select(WorkspaceHead.position).where(col(WorkspaceHead.workspace_id) == seeded.work))
    ).one()
    snapshot = WorkspaceSnapshot(id=uuid4(), workspace_id=seeded.work, user_id=seeded.student, position=position)
    session.add(snapshot)
    await session.flush()
    for run in runs:
        row = Execution(
            id=uuid4(), snapshot=snapshot.id, entry_id=entries[run.file], user_id=seeded.student,
            workspace_id=seeded.work, outputs=[{"text": run.output}], ok=run.ok,
        )
        session.add(row)
        by_file.setdefault(run.file, []).append(row.id)
    await session.commit()
    return by_file


MOST_DOCUMENT_TEXT = 400_000
"""`MOST_DOCUMENT_TEXT` in `frontend/src/lib/tutor/screen-files.ts`."""

MOST_DESCRIPTION = 100_000
"""`MOST_DESCRIPTION` there."""


async def _editor(
    client: Any, at: str, seeded: _Seeded, path: str, turn: Any, document: Document | None, browser: Browser,
    execution_ids: list[str],
) -> dict[str, Any]:
    """What the file's editor says of it as the question goes, as
    `buildFilesOnScreen` builds it: the text editor's view, or a structured
    document as itself -- its kind, its text as the editor has it, its
    description, and its picture, stored first as the browser stores one
    (`storePicture`: one of the workspace's loose blobs, named by its sha256)."""
    if document is None:
        return {"kind": "code", "visible_region": turn.visible, "execution_ids": execution_ids}
    picture_sha256 = None
    if document.picture is not None:
        data = document.picture.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        stored = await client.put(
            f"{at}/assets/{digest}",
            params={"purpose": "document-view"},
            content=data,
            headers={**seeded.header, "content-type": "image/png"},
        )
        assert stored.status_code == 200 and stored.json()["rejected"] is False, stored.text
        picture_sha256 = digest
    return {
        "kind": document.kind,
        "execution_ids": execution_ids,
        "model_text": browser.files[path][:MOST_DOCUMENT_TEXT],
        "description": document.description[:MOST_DESCRIPTION],
        "picture_sha256": picture_sha256,
    }


async def run_scenario(
    scenario: Scenario,
    make_tutor: Callable[[], Any],
    session: Any,
    client: Any,
    judge: Judge | None = None,
    prefilling: tuple[str, prefill.Settings] | None = None,
) -> ScenarioResult:
    """`scenario`, asked of the tutor `make_tutor` makes, through the real
    route. With `prefilling` (a name for the report, and the settings), every
    question is prefilled so rather than as the deployment would."""
    from main import app

    judge = judge or NoJudge()
    seeded = await seed(session, scenario)
    entries = await _entries(seeded.work, seeded.student)
    runs = await _record_runs(session, seeded, scenario.runs, entries)
    browser = Browser(files=dict(scenario.files), consent=scenario.consent)
    meter = Meter(make_tutor())
    # An answer is limited as it is for a student; how much one person may ask
    # is not, since every turn here is the same person's.
    as_much_as_asked = Limits(answers_at_once=None, questions_per_hour=None, dollars_per_person=None)
    generations = tutoring.Generations(meter, now, limits=as_much_as_asked)
    app.dependency_overrides[generations_dependency] = lambda: generations
    if prefilling is not None:
        settings = prefilling[1]

        async def prefilled_so() -> prefill.Settings:
            return settings

        app.dependency_overrides[prefill_dependency] = prefilled_so
    result = ScenarioResult(
        scenario=scenario, model=meter.model if prefilling is None else f"{meter.model} · prefill {prefilling[0]}"
    )
    at = f"/wsfs/workspaces/{seeded.work}"
    try:
        for index, turn in enumerate(scenario.turns):
            if turn.files:
                await wsfs.place(workspace=seeded.work, files=turn.files, user=seeded.student, warm=False)
                browser.files.update(turn.files)
                entries = await _entries(seeded.work, seeded.student)
            for path, ids in (await _record_runs(session, seeded, turn.runs, entries)).items():
                runs.setdefault(path, []).extend(ids)
            files_before = dict(browser.files)
            if hasattr(meter.inner, "bind"):
                meter.inner.bind(scenario, index, turn, browser.files)
            meter.turn = index
            first_round = len(meter.rounds)
            focused = turn.focused or next(iter(scenario.files))
            message_id = uuid4()
            response = await client.post(
                f"{at}/chat",
                headers=seeded.header,
                json={
                    "message_id": str(message_id),
                    "text": turn.say,
                    "focused_path": focused,
                    "files_on_screen": [
                        {
                            "entry": str(entries[focused]),
                            "path": focused,
                            "editor": await _editor(
                                client, at, seeded, focused, turn, scenario.documents_at(index).get(focused), browser,
                                [str(one) for one in runs.get(focused, [])[-5:]],
                            ),
                        }
                    ],
                    "background_tab_paths": [p for p in browser.files if p != focused],
                },
            )
            assert response.status_code == 200, response.text
            token = response.json()["token"]
            generation = generations.claim(token)
            assert generation is not None
            events: list[dict[str, Any]] = []
            async for piece in generation.follow():
                if not isinstance(piece, dict):
                    continue
                events.append(piece)
                if piece.get("type") == "tool" and piece.get("client"):
                    answer = browser.carry_out(str(piece["name"]), dict(piece.get("input") or {}))
                    posted = await client.post(
                        f"{at}/chat/tools", params={"token": token, "call": piece["id"]}, headers=seeded.header, json=answer
                    )
                    assert posted.status_code == 200, posted.text
            # The row is written after the generation ends: wait for its task.
            await asyncio.gather(*list(generations._running_tasks))  # pyright: ignore[reportPrivateUsage]
            if browser.changed:
                await wsfs.place(workspace=seeded.work, files=dict(browser.changed), user=seeded.student, warm=False)
                browser.changed.clear()
            row = (
                await session.exec(select(tutor_models.ChatAnswer).where(col(tutor_models.ChatAnswer.message_id) == message_id))
            ).first()
            await session.refresh(row) if row is not None else None
            prefilled = await reading.prefill_of(await session.connection(), row.id) if row is not None else None
            # A long file the tutor wrote is kept as its version, not in the
            # call (`kept.py`); the checks read what the call said.
            said = {one["id"]: one["input"] for one in events if one.get("type") == "tool"}
            parts = (kept.unkeep(row.parts, row.text) or []) if row is not None else []
            parts = [{**one, "input": said[one["id"]]} if one.get("name") == "write_file" else one for one in parts]
            trace = TurnTrace(
                turn_index=index,
                turn=turn,
                answer=row.text if row is not None else generation.text,
                failure=row.failure if row is not None else "no answer was recorded",
                parts=parts,
                rounds=meter.rounds[first_round:],
                events=events,
                files_before=files_before,
                model=meter.model,
                prefill=dict(prefilled) if prefilled else None,
            )
            trace.judged = await judge.score(scenario, trace)
            result.turns.append(trace)
            result.checks.append(run_checks(trace, scenario))
    finally:
        app.dependency_overrides.pop(generations_dependency, None)
        app.dependency_overrides.pop(prefill_dependency, None)
    return result
