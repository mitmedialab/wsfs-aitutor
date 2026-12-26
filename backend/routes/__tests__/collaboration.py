"""The collaboration routes: who may have a room, and the rooms `none` keeps.

Run as the test environment runs, with `COLLABORATION` unset, so the service
behind them is `Local`, whose rooms are in this process.
"""

from __future__ import annotations

import asyncio
import base64
import time
from dataclasses import replace
from uuid import UUID, uuid4

from fastapi import status
import httpx
from pycrdt import Doc, Text
import pytest
from pytest import MonkeyPatch

import routes.collaboration as collaboration

import wsfs.models as wsfs
from conftest import (
    TestClient,
    TestSession,
    TestStudent,
    TestStudentHeader,
    TestWorkspace,
)
from database.models.course_activity import ActivityRoleAccessBlock, ActivityUserAccessBlock
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from main import app
from wsfs.backend import get_backend
from wsfs.main import backend_dependency
from wsfs.__tests__.open_files import StubbedYSweet, text_in
from wsfs.__tests__.records import _Client, _student_in
from wsfs.collaboration import ICollaboration, Local, YSweet, name_room
from wsfs.documents import open_document
from wsfs.models import Entry, Type


def _serve_with(service: ICollaboration, monkeypatch: MonkeyPatch) -> None:
    """Every route, from here on."""
    backend = replace(get_backend(), collaboration=service)
    monkeypatch.setattr(collaboration, "get_backend", lambda: backend)
    monkeypatch.setitem(app.dependency_overrides, backend_dependency, lambda: backend)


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


async def _member(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> None:
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace.id).create(session)


def _b64(update: bytes) -> str:
    return base64.b64encode(update).decode()


async def test_without_a_room_the_answer_is_which_service(
    test_client: TestClient, test_student_header: TestStudentHeader
):
    response = await test_client.get("/collaboration/token", headers=[test_student_header])
    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {"provider": "none", "token": None, "client_token": None}


async def test_only_somebody_in_the_workspace_may_have_its_rooms(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    student_headers = [test_student_header]

    # The workspace's owner, not (yet) subscribed: no.
    for url in (f"/collaboration/token?room={room}", f"/collaboration/rooms/{room}"):
        assert (await test_client.get(url, headers=student_headers)).status_code == 403, url
    send_response = await test_client.post(
        "/collaboration/rooms", json={"room": room, "update": _b64(b"\x00\x00")}, headers=student_headers
    )
    assert send_response.status_code == 403

    await _member(test_session, test_student, test_workspace)
    assert (await test_client.get(f"/collaboration/token?room={room}", headers=student_headers)).json() == {
        "provider": "none",
        "token": None,
        "client_token": None,
    }

    # Not a room at all, half the name of one, and one of an entry nobody made.
    for other in ("not-a-room", room[:36], name_room(uuid4(), uuid4())):
        assert (
            await test_client.get(f"/collaboration/token?room={other}", headers=student_headers)
        ).status_code == 403
    assert (await test_client.get(f"/collaboration/token?room={room}")).status_code in (401, 403)


async def test_what_one_tab_sends_another_reads(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]

    one = open_document()
    one["content"] += "print('hello')\n"
    send_response = await test_client.post(
        "/collaboration/rooms", json={"room": room, "update": _b64(one.get_update())}, headers=student_headers
    )
    assert send_response.status_code == status.HTTP_200_OK, send_response.text
    # Half a letter, which ended the process.
    refused = await test_client.post(
        "/collaboration/rooms", json={"room": room, "update": "AQFNAAQBB2NvbnRlbnQCYYAA"}, headers=student_headers
    )
    assert refused.status_code == 422, refused.text

    other = Doc()
    other["content"] = Text()
    read_response = await test_client.get(f"/collaboration/rooms/{room}", headers=student_headers)
    other.apply_update(base64.b64decode(read_response.json()["update"]))
    assert str(other["content"]) == "print('hello')\n"
    assert one.get_update(base64.b64decode(read_response.json()["state"])) == b"\x00\x00"  # nothing to send

    # Caught up, a tab is sent nothing new; after another edit, only that.
    caught_up = _b64(other.get_state())
    # As a parameter, so it is URL-encoded as the browser's client does: a
    # state vector's base64 can hold `+`, which a raw query reads as a space.
    since = {"since": caught_up}
    again = await test_client.get(f"/collaboration/rooms/{room}", params=since, headers=student_headers)
    unchanged_doc = Doc()
    unchanged_doc.apply_update(base64.b64decode(again.json()["update"]))
    assert unchanged_doc.get_state() == Doc().get_state()

    before = one.get_state()
    one["content"] += "print('again')\n"
    await test_client.post(
        "/collaboration/rooms",
        json={"room": room, "update": _b64(one.get_update(before))},
        headers=student_headers,
    )
    newer = await test_client.get(f"/collaboration/rooms/{room}", params=since, headers=student_headers)
    other.apply_update(base64.b64decode(newer.json()["update"]))
    assert str(other["content"]) == "print('hello')\nprint('again')\n"

    # Garbage is refused, not merged.
    for garbage in ("%%%", "////"):
        bad = await test_client.get(
            f"/collaboration/rooms/{room}", params={"since": garbage}, headers=student_headers
        )
        assert bad.status_code == 422, bad.text


# -- watching ----------------------------------------------------------------------


def _typed(text: str) -> bytes:
    doc = open_document()
    doc["content"] += text
    return doc.get_update()


async def _watch(test_client: TestClient, headers, rooms: dict[str, str | None]):
    return await test_client.post("/collaboration/rooms/watch", json={"rooms": rooms}, headers=headers)


async def test_a_watch_answers_at_once_for_what_it_has_not_heard_and_waits_otherwise(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]
    monkeypatch.setattr(collaboration, "WATCH_SECONDS", 0.3)

    first = await _watch(test_client, student_headers, {room: None})
    assert first.status_code == status.HTTP_200_OK, first.text
    version = first.json()["rooms"][room]

    # Nothing written since: it waits the whole time, then says nothing changed.
    began = time.monotonic()
    quiet = await _watch(test_client, student_headers, {room: version})
    assert quiet.json() == {"rooms": {}}
    assert time.monotonic() - began >= 0.3

    # A version from before a restart (another epoch) is not this one.
    assert (await _watch(test_client, student_headers, {room: "gone.0"})).json() == {"rooms": {room: version}}


async def _woken_by(write, test_client: TestClient, headers, room: str, version: str):
    """A watch held open, then `write`: how long the watch took to answer once
    the write was done, and what it said."""
    watch_task = asyncio.create_task(_watch(test_client, headers, {room: version}))
    await asyncio.sleep(0.2)
    assert not watch_task.done(), "it answered before anything was written"
    await write()
    write_time = time.monotonic()
    answer = await asyncio.wait_for(watch_task, 5)
    return time.monotonic() - write_time, answer.json()


async def test_a_watch_wakes_when_a_tab_sends(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]
    monkeypatch.setattr(collaboration, "WATCH_SECONDS", 20.0)
    version = (await _watch(test_client, student_headers, {room: None})).json()["rooms"][room]

    async def a_tab_sends():
        send_response = await test_client.post(
            "/collaboration/rooms",
            json={"room": room, "update": _b64(_typed("from a tab\n"))},
            headers=student_headers,
        )
        assert send_response.status_code == status.HTTP_200_OK, send_response.text

    took, answer = await _woken_by(a_tab_sends, test_client, student_headers, room, version)
    assert took < 2, took
    assert answer["rooms"][room] != version


async def test_a_watch_is_woken_only_by_its_own_rooms(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    watched_entry = await _room_in(test_session, test_workspace)
    other = await _room_in(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]
    monkeypatch.setattr(collaboration, "WATCH_SECONDS", 0.6)
    both = (await _watch(test_client, student_headers, {watched_entry: None, other: None})).json()["rooms"]
    assert set(both) == {watched_entry, other}

    began = time.monotonic()
    watch_task = asyncio.create_task(_watch(test_client, student_headers, {watched_entry: both[watched_entry]}))
    await asyncio.sleep(0.1)
    service = get_backend().collaboration
    assert isinstance(service, Local)
    await service.send(other, _typed("elsewhere\n"))
    assert (await watch_task).json() == {"rooms": {}}
    assert time.monotonic() - began >= 0.6, "another room's write ended the watch early"


async def test_only_somebody_in_the_workspace_may_watch_its_rooms(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    student_headers = [test_student_header]
    assert (await _watch(test_client, student_headers, {room: None})).status_code == 403

    await _member(test_session, test_student, test_workspace)
    assert (await _watch(test_client, student_headers, {room: None})).status_code == 200
    # One room that is not theirs refuses the lot, as does one that is no room.
    for other in (name_room(uuid4(), uuid4()), "not-a-room"):
        assert (await _watch(test_client, student_headers, {room: None, other: None})).status_code == 403, other
    assert (await _watch(test_client, student_headers, {})).status_code == 422
    assert (await test_client.post("/collaboration/rooms/watch", json={"rooms": {room: None}})).status_code in (401, 403)


async def test_watching_is_for_none_only(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _room_in(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    _serve_with(YSweet("ys://127.0.0.1:8080"), monkeypatch)
    assert (await _watch(test_client, [test_student_header], {room: None})).status_code == 404


# -- a file and its room, when the service fails --------------------------------------


async def test_a_service_that_is_down_keeps_nobody_from_a_file_and_a_damaged_room_goes_on_in_another(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    stub = StubbedYSweet()

    def connect() -> None:
        """As a backend that has just started does."""
        service = YSweet("ys://127.0.0.1:8080", transport=httpx.MockTransport(stub))
        _serve_with(service, monkeypatch)

    connect()
    monkeypatch.setenv("COLLABORATION", "y-sweet")
    entry, version = await me.create("main.py", "one\n")

    rooms: list[str] = []

    async def opens() -> str:
        opened = await test_client.post(f"{me.at}/documents/{entry}", json={}, headers=[test_student_header])
        assert opened.status_code == 200 and opened.json()["version"] == str(version), opened.text
        rooms.append(name_room(entry, UUID(opened.json()["document"])))
        return text_in(base64.b64decode(opened.json()["update"]))

    async def asks_for_a_token() -> httpx.Response:
        return await test_client.get(f"/collaboration/token?room={rooms[-1]}", headers=[test_student_header])

    async def joins() -> str:
        token = await asks_for_a_token()
        assert token.status_code == 200, token.text
        return token.json()["client_token"]["docId"]

    assert await opens() == "one\n" and await joins() == rooms[-1]
    stub.is_down = True
    with caplog.at_level("WARNING"):
        refused = await asks_for_a_token()
        assert refused.status_code == 503 and int(refused.headers["Retry-After"]) > 0, refused.text
        assert await opens() == "one\n"
        version, answer = await me.write(entry, version, "one\ntwo\n")
        assert answer["rejected"] is False and await opens() == "one\ntwo\n"
    assert {(record.name, record.exc_info) for record in caplog.records} == {("main", None), ("wsfs.main", None)}, caplog.text
    stub.is_down = False

    assert len({*rooms}) == 1
    stub.damaged.add(rooms[-1])
    other = await joins()
    assert other != rooms[-1] and await opens() == "one\ntwo\n"

    # Everybody goes to the same one, also when the backend starts again.
    connect()
    assert await joins() == other
