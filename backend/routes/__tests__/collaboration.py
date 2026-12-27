"""Who is let into a file's room at the documents' host, and as what
(`routes/collaboration.py`)."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from base64 import urlsafe_b64decode
from typing import Any
from uuid import UUID, uuid4

import pytest

import wsfs.models as wsfs
from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.filesystems import a_course, created, someone, tables
from routes import filesystems
from wsfs.host import name_room, read_secret
from wsfs.models import Entry, Type


async def _room_in(session: TestSession, workspace: TestWorkspace) -> str:
    """That of a file made for it."""
    # Who may open the activity is read on the way in, blocks included.
    await create_tables_for_models(
        session, WorkspaceSubscription, ActivityRoleAccessBlock, ActivityUserAccessBlock, *wsfs.TABLES
    )
    entry = Entry(id=uuid4(), workspace_id=workspace.id, type=Type.FILE)
    session.add(entry)
    await session.commit()
    return name_room(entry.id, uuid4())


def read_token(token: str) -> dict[str, Any]:
    """As the host does (`hocuspocus/src/token.ts`), in as many steps."""
    said, signature = token.split(".")
    assert "=" not in token
    signed = hmac.new(read_secret().encode(), said.encode(), hashlib.sha256).digest()
    assert urlsafe_b64decode(signature + "=" * (-len(signature) % 4)) == signed
    return json.loads(urlsafe_b64decode(said + "=" * (-len(said) % 4)))


async def test_without_a_room_the_answer_is_where_the_host_is(
    test_client: TestClient, test_student_header: TestStudentHeader, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.delenv("HOCUSPOCUS_PUBLIC_URL", raising=False)
    response = await test_client.get("/collaboration/token", headers=[test_student_header])
    assert response.json() == {"url": None, "token": None, "writable": False}
    monkeypatch.setenv("HOCUSPOCUS_PUBLIC_URL", "wss://typing.example.edu")
    response = await test_client.get("/collaboration/token", headers=[test_student_header])
    assert response.json() == {"url": "wss://typing.example.edu", "token": None, "writable": False}
    assert (await test_client.get("/collaboration/token")).status_code == 401


async def test_only_somebody_in_the_workspace_may_have_its_rooms(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)

    async def ask(room: str) -> Any:
        return await test_client.get("/collaboration/token", params={"room": room}, headers=[test_student_header])

    # The workspace's owner, not (yet) subscribed: no.
    assert (await ask(room)).status_code == 403
    await WorkspaceSubscription(user_id=test_student.id, workspace_id=test_workspace.id).create(test_session)
    answer = (await ask(room)).json()
    assert answer["writable"] is True
    says = read_token(answer["token"])
    assert 9 * 60 < says.pop("exp") - time.time() <= 10 * 60, "nobody stays for longer without being asked again"
    assert says == {"room": room, "user": str(test_student.id), "write": True}

    entry = UUID(room[:36])
    for no_room in (name_room(uuid4(), entry), str(entry), f"{room}x", f"{entry}_{entry}", "x", "", room.upper()):
        assert (await ask(no_room)).status_code == 403, no_room


async def test_somebody_who_may_only_read_is_let_in_to_read(test_session: TestSession, test_client: TestClient):
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    student, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    files = await filesystems.ensure_workspace(test_session, "activity", activity_id=event.id)
    entry = uuid4()
    response = await test_client.post(
        f"/wsfs/workspaces/{files}/transactions", headers=instructors, json=created(entry, "guide.md")
    )
    assert response.status_code == 200, response.text
    room = name_room(entry, uuid4())
    answer = (await test_client.get("/collaboration/token", params={"room": room}, headers=students)).json()
    assert answer["writable"] is False
    says = read_token(answer["token"])
    assert (says["user"], says["write"]) == (str(student.id), False)
    answer = (await test_client.get("/collaboration/token", params={"room": room}, headers=instructors)).json()
    assert answer["writable"] is True and read_token(answer["token"])["write"] is True
