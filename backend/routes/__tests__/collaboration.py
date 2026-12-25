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
import httpx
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
from wsfs import keeper as keeping
from wsfs.__tests__.keeper import _doc, _StubbedYSweet
from wsfs.__tests__.records import _student_in
from wsfs.collaboration import InMemory, YSweet, generation, ysweet
from wsfs.collaboration.names import RoomNames
from wsfs.keeper import WsfsFiles
from wsfs.models import Entry, Type
from wsfs.room_loss import text_in
from wsfs.rooms import StoredFile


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


async def test_a_room_the_service_lost_is_whole_again_before_anybody_joins(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: MonkeyPatch,
):
    """Under Y-Sweet, which makes a room it does not have by being asked for
    it, and says nothing. This backend was running all the while, and remembers
    the room as being where its file is. The copy is this database's
    (`wsfs_room_copies`)."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    stub, keeper = _StubbedYSweet(), get_backend().keeper

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/auth"):
            return httpx.Response(200, json={"docId": request.url.path.split("/")[2]})
        return stub(request)

    service = YSweet("ys://127.0.0.1:8080", transport=httpx.MockTransport(answer))
    monkeypatch.setattr(keeper, "_collaboration", service)
    monkeypatch.setattr(keeping, "_QUIET", 0.01)
    monkeypatch.setenv("COLLABORATION", "y-sweet")

    entry, version = await me.create("main.py", "one\n")
    room = str(entry)

    async def opens() -> str:
        opened = await test_client.post(
            f"/wsfs/workspaces/{test_workspace.id}/rooms/{room}/open", headers=[test_student_header]
        )
        assert opened.json() == {"base": str(version)}, opened.text
        return text_in(stub.rooms[room].get_update())

    async def comes_back_by_itself() -> str:
        token = await test_client.get(f"/collaboration/token?room={room}", headers=[test_student_header])
        assert token.json()["client_token"] == {"docId": room}, token.text
        return text_in(stub.rooms[room].get_update())

    assert await opens() == "one\n"
    typed = _doc()
    typed.apply_update(stub.rooms[room].get_update())
    typed.get("content", type=Text).insert(4, "two\n")
    stub.rooms[room].apply_update(typed.get_update())
    version, _ = await me.write(entry, version, "one\ntwo\n", shared=True)
    await keeper._copying[room]
    copy = (await test_session.exec(select(wsfs.RoomCopy))).one()
    assert copy.version == version and text_in(copy.document) == "one\ntwo\n"

    version, _ = await me.write(entry, version, "zero\none\ntwo\n")  # by a program, while nobody looks
    for joins in (opens, comes_back_by_itself):
        for lost in (lambda: stub.rooms.clear(), lambda: stub.rooms.update({room: Doc()})):
            lost()
            assert await joins() == "zero\none\ntwo\n"
            assert keeper._room_states[room] == (True, str(version))
    stub.rooms[room].apply_update(typed.get_update())  # the browser that typed it comes back
    assert text_in(stub.rooms[room].get_update()) == "zero\none\ntwo\n"
    whole = await test_client.post(
        f"/wsfs/workspaces/{test_workspace.id}/rooms/{room}/whole", headers=[test_student_header]
    )
    assert whole.json() == {"whole": True}, whole.text


async def test_a_service_that_is_down_is_answered_503_and_a_damaged_room_goes_on_in_another(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    me = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    stub, keeper = _StubbedYSweet(), get_backend().keeper

    def connect() -> None:
        """As a backend that has just started does."""
        names = RoomNames(get_backend().database)
        service = YSweet("ys://127.0.0.1:8080", names=names, transport=httpx.MockTransport(stub))
        monkeypatch.setattr(keeper, "_collaboration", service)

    connect()
    monkeypatch.setattr(ysweet, "_BETWEEN_LOOKS", 0.001)
    monkeypatch.setenv("COLLABORATION", "y-sweet")
    entry, version = await me.create("main.py", "one\n")
    room = str(entry)
    unopened, _ = await me.create("later.py", "two\n")

    async def joins() -> list[httpx.Response]:
        opened = await test_client.post(
            f"/wsfs/workspaces/{test_workspace.id}/rooms/{room}/open", headers=[test_student_header]
        )
        token = await test_client.get(f"/collaboration/token?room={room}", headers=[test_student_header])
        return [opened, token]

    assert [answer.status_code for answer in await joins()] == [200, 200]
    stub.is_down = True
    with caplog.at_level("WARNING"):
        for answer in await joins():
            assert answer.status_code == 503, answer.text
            assert int(answer.headers["Retry-After"]) > 0
        # Answered before it is tried, and then nobody is there to be told: raised,
        # it cost whoever used the connection next their request.
        warmed = await test_client.post(
            f"/wsfs/workspaces/{test_workspace.id}/rooms/{unopened}/warm", headers=[test_student_header]
        )
        assert warmed.status_code == 202, warmed.text
    said = [(record.name, record.exc_info) for record in caplog.records]
    assert said == [("main", None), ("main", None), ("wsfs.main", None)], caplog.text
    stub.is_down = False

    stub.damaged.add(room)
    opened, token = await joins()
    assert opened.json() == {"base": str(version)}
    other = token.json()["client_token"]["docId"]
    assert other != room
    assert text_in(stub.rooms[other].get_update()) == "one\n"

    # Where the room stands moves with every save, and its name stays; so it
    # does when the backend starts again.
    _ = await me.write(entry, version, "one\ntwo\n", shared=True)
    row = (await test_session.exec(select(wsfs.Room))).one()
    assert (row.entry_id, row.other_name) == (entry, other)
    connect()
    assert (await joins())[1].json()["client_token"]["docId"] == other


async def test_opening_a_file_under_none_keeps_what_both_sides_said_and_no_copy(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: MonkeyPatch,
):
    """Its rooms are in the files' own database: there is no service to lose
    one. What can differ is typing nobody stored, and a program's write."""
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    monkeypatch.setattr(keeping, "_QUIET", 0.01)
    keeper = get_backend().keeper
    entry, version = await me.create("main.py", "one\n")
    path = f"/wsfs/workspaces/{test_workspace.id}/rooms/{entry}/open"

    async def opens() -> str:
        opened = await test_client.post(path, headers=[test_student_header])
        assert opened.json() == {"base": str(version)}, opened.text
        return text_in(await keeper.collaboration.document(str(entry)))

    assert await opens() == "one\n"
    typed = _doc()
    typed.apply_update(await keeper.collaboration.document(str(entry)))
    typed.get("content", type=Text).insert(4, "typed\n")
    await keeper.collaboration.send(str(entry), typed.get_update())
    assert await opens() == "one\ntyped\n"
    version, _ = await me.write(entry, version, "zero\none\n")
    assert await opens() == "zero\none\ntyped\n"
    version, _ = await me.write(entry, version, "zero\none\ntyped\n", shared=True)
    assert str(entry) not in keeper._copying
    assert (await test_session.exec(select(wsfs.RoomCopy))).all() == []


async def test_what_a_file_said_before_a_version_is_read_newest_first(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    me = await _student_in(
        test_session, test_client, test_student, test_student_header, test_workspace.id
    )
    entry, version = await me.create("main.py", "0")
    said = [StoredFile("0", str(version))]
    for text in ("01", "012", "0123"):
        version, _ = await me.write(entry, version, text)
        said.insert(0, StoredFile(text, str(version)))
    files = WsfsFiles(get_backend().schema, get_backend().database)
    assert await files.older(str(entry), str(version), 10) == said[1:]
    assert await files.older(str(entry), str(version), 2) == said[1:3]
