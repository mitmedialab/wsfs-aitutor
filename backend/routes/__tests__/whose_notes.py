"""Whose work, and whose notes beside it (`filesystems.work_of`, `filesystems.learner`).

- a person's work in an activity is the one every route finds;
- two first opens at once make one workspace, and one subscription to it,
  and answer it to both, even when the lock is passed by;
- whose tutor's notes go with a person's work: the owner's when course staff
  look at it, each person's own otherwise;
- the files route opens those same notes: staff naming a student get the
  student's, a classmate in the student's shared work gets their own beside
  it, and anybody else naming somebody is refused, with nothing made.

What the tutor itself reads and writes beside the work, by the same rule, is
in `llms/tutor/__tests__/folders.py`. Every name here is made up.
"""

import asyncio
from uuid import uuid4

import pytest
from fastapi import status
from sqlmodel import col, select

from conftest import TestClient, TestSession
from database.models.file_system import StarterFile, StarterFileMetaData, StarterFilePlacement
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from routes.__tests__.roles import course_with_events
from routes.workspace import endpoints
from utils.base58 import decode_uuid, encode_uuid


async def _tables(session: TestSession):
    await tables(session)
    await create_tables_for_models(session, StarterFile, StarterFileMetaData, StarterFilePlacement)


async def test_a_persons_work_is_the_one_every_route_finds(test_session: TestSession, test_client: TestClient):
    await _tables(test_session)
    course, event, _ = await a_course(test_session)
    student, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    works = [(await work_of(test_session, student, event)).id]
    activity = encode_uuid(event.id)

    assert await filesystems.work_of(test_session, student.id, event.id) == works[0]
    assert await filesystems.work_of(test_session, student.id, uuid4()) is None

    default = await test_client.get(
        "/workspace/default", headers=students, params={"slug_or_activity_id": activity}
    )
    assert default.status_code == status.HTTP_200_OK, default.text
    assert (default.json()["raw_workspace_id"], default.json()["new"]) == (str(works[0]), False)

    # Staff are shown the same one once it is shared.
    share_response = await test_client.post(
        "/workspace/share", headers=students, json={"workspace_id": encode_uuid(works[0])}
    )
    assert share_response.status_code == status.HTTP_204_NO_CONTENT, share_response.text
    owner_view = await test_client.get(
        "/workspace/default/owner",
        headers=instructors,
        params={"owner": encode_uuid(student.id), "slug_or_activity_id": activity},
    )
    assert owner_view.status_code == status.HTTP_200_OK, owner_view.text
    assert owner_view.json()["raw_workspace_id"] == str(works[0])

    # And so is the tutor's notes' work.
    notes = await test_client.get(
        "/workspace/files",
        headers=instructors,
        params={"kind": "tutor", "activity": activity, "user": encode_uuid(student.id)},
    )
    assert notes.status_code == status.HTTP_200_OK, notes.text
    work_id = (
        await test_session.exec(
            select(Workspace.for_workspace_id).where(Workspace.id == decode_uuid(notes.json()["workspace_id"]))
        )
    ).one()
    assert work_id == works[0]


@pytest.mark.parametrize("locked", [True, False], ids=["under the lock", "with the lock passed by"])
async def test_two_first_opens_at_once_make_one_workspace(
    locked: bool, test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    """The lock keeps the second open from trying to make one at all;
    without it, the database's rule does, and the second answers the
    first's rather than a 500."""
    if not locked:

        async def passed_by(*_: object) -> None:
            pass

        monkeypatch.setattr(endpoints, "one_at_a_time", passed_by)
    await _tables(test_session)
    course, event, _ = await a_course(test_session)
    student, students = await someone(test_session, (course, "student"))

    answers = await asyncio.gather(
        *(
            test_client.get(
                "/workspace/default", headers=students, params={"slug_or_activity_id": encode_uuid(event.id)}
            )
            for _ in range(6)
        )
    )
    assert [answer.status_code for answer in answers] == [status.HTTP_200_OK] * 6, [a.text for a in answers]
    assert len({answer.json()["raw_workspace_id"] for answer in answers}) == 1
    assert sum(answer.json()["new"] for answer in answers) == 1

    work_ids = (
        await test_session.exec(
            select(Workspace.id).where(Workspace.kind == "work").where(Workspace.user_id == student.id)
        )
    ).all()
    assert len(work_ids) == 1
    subscriptions = (
        await test_session.exec(
            select(WorkspaceSubscription.id).where(col(WorkspaceSubscription.workspace_id) == work_ids[0])
        )
    ).all()
    assert len(subscriptions) == 1


async def test_whose_notes_go_with_a_persons_work(test_session: TestSession):
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    student, _ = await someone(test_session, (course, "student"))
    viewers = {
        "the student": student,
        "a classmate": (await someone(test_session, (course, "student")))[0],
        "its instructor": (await someone(test_session, (course, "instructor")))[0],
        "its assistant": (await someone(test_session, (course, "assistant")))[0],
        "a platform admin": (await someone(test_session, platform_admin=True))[0],
        "somebody else": (await someone(test_session))[0],
    }

    learners = {
        name: await filesystems.learner(test_session, viewer.id, student.id, course.id)
        for name, viewer in viewers.items()
    }
    assert learners == {
        "the student": student.id,
        "a classmate": viewers["a classmate"].id,
        "its instructor": student.id,
        "its assistant": student.id,
        "a platform admin": student.id,
        "somebody else": viewers["somebody else"].id,
    }
    # Staff in work of their own are their own learner.
    instructor = viewers["its instructor"]
    assert await filesystems.learner(test_session, instructor.id, instructor.id, course.id) == instructor.id


async def test_the_files_route_opens_the_notes_the_tutor_reads_beside_a_persons_work(
    test_session: TestSession, test_client: TestClient
):
    await tables(test_session)
    course, [event] = await course_with_events(test_session, -1, peer_to_peer=True)
    student, students = await someone(test_session, (course, "student"))
    classmate, classmates = await someone(test_session, (course, "student"))
    outsider, outsiders = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    work = await work_of(test_session, student, event)
    share_response = await test_client.post("/workspace/share", headers=students, json={"workspace_id": encode_uuid(work.id)})
    assert share_response.status_code == status.HTTP_204_NO_CONTENT, share_response.text
    join_response = await test_client.post(
        "/workspace/subscribe", headers=classmates, json={"workspace_id": encode_uuid(work.id)}
    )
    assert join_response.status_code == status.HTTP_200_OK, join_response.text
    activity, owner = encode_uuid(event.id), encode_uuid(student.id)

    async def open_files(header, kind: str, **query) -> tuple[int, dict]:
        response = await test_client.get("/workspace/files", headers=header, params={"kind": kind, **query})
        return response.status_code, response.json()

    async def scope_of(opened_view: dict):
        return (
            await test_session.exec(
                select(Workspace.for_workspace_id, Workspace.user_id).where(
                    Workspace.id == decode_uuid(opened_view["workspace_id"])
                )
            )
        ).one()

    # Staff naming the student: the student's notes, the ones the student opens.
    code, staffs_view = await open_files(instructors, "tutor", activity=activity, user=owner)
    assert code == status.HTTP_200_OK, staffs_view
    assert staffs_view["title"] == f"Tutor's notes on {student.email}"
    code, students_view = await open_files(students, "tutor", activity=activity)
    assert students_view["workspace_id"] == staffs_view["workspace_id"]
    assert await scope_of(students_view) == (work.id, student.id)

    # A classmate in the work, naming its owner: their own notes beside it,
    # which they read and their tutor writes.
    code, classmates_view = await open_files(classmates, "tutor", activity=activity, user=owner)
    assert code == status.HTTP_200_OK, classmates_view
    assert (classmates_view["title"], classmates_view["readonly"]) == ("Your tutor's notes", True)
    assert await scope_of(classmates_view) == (work.id, classmate.id)
    code, memory = await open_files(classmates, "memory", activity=activity, user=owner)
    assert (code, memory["title"]) == (status.HTTP_200_OK, "What your tutors remember")

    # Somebody not in it, naming its owner: refused, and nothing made for them.
    assert (await open_files(outsiders, "tutor", activity=activity, user=owner))[0] == status.HTTP_403_FORBIDDEN
    assert (await open_files(outsiders, "memory", activity=activity, user=owner))[0] == status.HTTP_403_FORBIDDEN
    assert (await test_session.exec(select(Workspace.id).where(Workspace.user_id == outsider.id))).all() == []

    # The course's files are nobody's, whoever is named: no email comes back.
    code, course_files = await open_files(outsiders, "course", activity=activity, user=owner)
    assert code == status.HTTP_200_OK, course_files
    assert course_files["email"] is None
