"""The collaboration routes: who may have a room, and the rooms `none` keeps.

Run as the test environment runs, with `COLLABORATION` unset, so the service
behind them is `Local`: the database's own rooms.
"""

from __future__ import annotations

import asyncio
import base64
import time
from uuid import UUID, uuid4

from fastapi import status
from pycrdt import Doc, Text
import pytest
from pytest import MonkeyPatch
from sqlmodel import select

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
from wsfs.backend import get_backend
from wsfs.collaboration import InMemory, generation
from wsfs.models import Entry, Type


async def _entry_of(session: TestSession, workspace: TestWorkspace) -> str:
    # Who may open the activity is read on the way in, blocks included.
    await create_tables_for_models(
        session, WorkspaceSubscription, ActivityRoleAccessBlock, ActivityUserAccessBlock, *wsfs.TABLES
    )
    entry = Entry(id=uuid4(), workspace_id=workspace.id, type=Type.FILE)
    session.add(entry)
    await session.commit()
    return str(entry.id)


async def _member(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> None:
    await WorkspaceSubscription(user_id=student.id, workspace_id=workspace.id).create(session)


def _b64(update: bytes) -> str:
    return base64.b64encode(update).decode()


async def test_without_a_room_the_answer_is_which_service(
    test_session: TestSession, test_client: TestClient, test_student_header: TestStudentHeader
):
    await create_tables_for_models(test_session, wsfs.RoomsGeneration)
    response = await test_client.get("/collaboration/token", headers=[test_student_header])
    assert response.status_code == status.HTTP_200_OK
    answer = response.json()
    generation = answer.pop("generation")
    assert answer == {"provider": "none", "token": None, "client_token": None}
    # The first generation, and the same every time it is asked for. Empty, so
    # that browsers' copies keep the names they had before generations existed.
    assert generation == ""
    again = await test_client.get("/collaboration/token", headers=[test_student_header])
    assert again.json()["generation"] == generation


async def test_a_reset_forgets_every_room_and_starts_a_new_generation(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """What a change of service asks for (COLLABORATION.md): the next open of
    any file makes its room afresh, and browsers drop the copies they kept of
    the old one, which would otherwise be merged into the new one twice over."""
    room = await _entry_of(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    test_session.add(wsfs.Room(entry_id=UUID(room), base=None))
    test_session.add(wsfs.LocalRoom(room=room, document=b""))
    await test_session.commit()
    student_headers = [test_student_header]
    before = (await test_client.get("/collaboration/token", headers=student_headers)).json()["generation"]
    # Every room, this test's and any others a test before it settled in
    # the database they all share.
    rooms = len((await test_session.exec(select(wsfs.Room))).all())
    locals_ = len((await test_session.exec(select(wsfs.LocalRoom))).all())
    assert rooms >= 1 and locals_ >= 1

    fresh, room_count, local = await generation.reset(test_session)

    assert (room_count, local) == (rooms, locals_)
    assert (await test_session.exec(select(wsfs.Room))).all() == []
    assert (await test_session.exec(select(wsfs.LocalRoom))).all() == []
    after = (await test_client.get("/collaboration/token", headers=student_headers)).json()["generation"]
    assert after == fresh != before
    # A room's own answer is unchanged by it.
    assert (await test_client.get(f"/collaboration/token?room={room}", headers=student_headers)).json() == {
        "provider": "none",
        "token": None,
        "client_token": None,
        "generation": None,
    }


async def test_a_start_under_another_service_is_refused_while_there_are_rooms(
    test_session: TestSession,
    test_workspace: TestWorkspace,
):
    """Changing COLLABORATION and restarting would leave the database believing
    in rooms the new service lacks, and browsers merging old rooms' copies into
    new ones. So the start stops, until a reset."""
    await create_tables_for_models(test_session, wsfs.RoomsGeneration)
    room = await _entry_of(test_session, test_workspace)
    # Nothing to lose yet: the first start claims its service, and a change
    # before any room exists is allowed.
    await generation.claim(test_session, "none")
    await generation.claim(test_session, "y-sweet")
    await generation.claim(test_session, "y-sweet")

    test_session.add(wsfs.Room(entry_id=UUID(room), base=None))
    await test_session.commit()

    with pytest.raises(generation.ServiceChange, match="rooms are in y-sweet"):
        await generation.claim(test_session, "liveblocks")
    # Still y-sweet's, and y-sweet still starts.
    await generation.claim(test_session, "y-sweet")

    await generation.reset(test_session)
    await generation.claim(test_session, "liveblocks")
    row = (await test_session.exec(select(wsfs.RoomsGeneration))).one()
    assert row.service == "liveblocks"


async def test_only_somebody_in_the_workspace_may_have_its_rooms(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _entry_of(test_session, test_workspace)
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
        "generation": None,
    }

    # Not an entry at all, and an entry nobody made.
    for other in ("not-a-room", str(uuid4())):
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
    room = await _entry_of(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]

    one = Doc()
    one["content"] = Text()
    one["content"] += "print('hello')\n"
    send_response = await test_client.post(
        "/collaboration/rooms", json={"room": room, "update": _b64(one.get_update())}, headers=student_headers
    )
    assert send_response.status_code == status.HTTP_200_OK, send_response.text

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
    bad = await test_client.get(f"/collaboration/rooms/{room}?since=%%%", headers=student_headers)
    assert bad.status_code == 422


# -- watching ----------------------------------------------------------------------


def _typed(text: str) -> bytes:
    doc = Doc()
    doc["content"] = Text()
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
    room = await _entry_of(test_session, test_workspace)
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


async def test_a_watch_wakes_when_a_tab_sends_and_when_the_keeper_writes(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    room = await _entry_of(test_session, test_workspace)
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
    after_the_tab = answer["rooms"][room]
    assert after_the_tab != version

    # The tutor's edits and a restored version go through the keeper's service.
    async def the_keeper_writes():
        await get_backend().keeper.collaboration.send(room, _typed("from the server\n"))

    took, answer = await _woken_by(the_keeper_writes, test_client, student_headers, room, after_the_tab)
    assert took < 2, took
    assert answer["rooms"][room] not in (version, after_the_tab)


async def test_a_watch_is_woken_only_by_its_own_rooms(
    monkeypatch: MonkeyPatch,
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    watched_entry = await _entry_of(test_session, test_workspace)
    other = await _entry_of(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    student_headers = [test_student_header]
    monkeypatch.setattr(collaboration, "WATCH_SECONDS", 0.6)
    both = (await _watch(test_client, student_headers, {watched_entry: None, other: None})).json()["rooms"]
    assert set(both) == {watched_entry, other}

    began = time.monotonic()
    watch_task = asyncio.create_task(_watch(test_client, student_headers, {watched_entry: both[watched_entry]}))
    await asyncio.sleep(0.1)
    service = get_backend().keeper.collaboration
    await service.create(other)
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
    room = await _entry_of(test_session, test_workspace)
    student_headers = [test_student_header]
    assert (await _watch(test_client, student_headers, {room: None})).status_code == 403

    await _member(test_session, test_student, test_workspace)
    assert (await _watch(test_client, student_headers, {room: None})).status_code == 200
    # One room that is not theirs refuses the lot, as does one that is no room.
    for other in (str(uuid4()), "not-a-room"):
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
    room = await _entry_of(test_session, test_workspace)
    await _member(test_session, test_student, test_workspace)
    monkeypatch.setattr(get_backend().keeper, "_collaboration", InMemory())
    assert (await _watch(test_client, [test_student_header], {room: None})).status_code == 404
