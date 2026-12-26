"""The services the keeper can be handed, checked against one another.

`Local` (what `COLLABORATION=none` uses) against the test database; `YSweet`
and `Liveblocks` against a recorder, for the shape of what they send; `read_collaboration_kind`
and `from_environment` for what the environment may and may not ask for.
(`warming.py` has the rest of what `Liveblocks` sends.)
"""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any
from uuid import uuid4

import httpx
import pytest
from pycrdt import Doc, Text

from conftest import TestSession
from database.root import Database
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs.collaboration import (
    InMemory,
    Liveblocks,
    Local,
    RefusedUpdate,
    RoomNotFound,
    ServiceAway,
    YSweet,
    read_collaboration_kind,
    from_environment,
)
from wsfs.collaboration.ysweet import parse_connection_string
from wsfs.models import LocalRoom


def _typed(text: str, doc: Doc | None = None) -> tuple[Doc, bytes]:
    doc = doc or Doc()
    doc["content"] = Text()
    before = doc.get_state()
    doc["content"] += text
    return doc, doc.get_update(before)


def _text(update: bytes) -> str:
    doc = Doc()
    doc["content"] = Text()
    if update:
        doc.apply_update(update)
    return str(doc["content"])


# -- Local: the rooms this backend keeps itself, in its database ----------------------


async def test_local_rooms_read_empty_until_written(test_session: TestSession, test_db: Database):
    await create_tables_for_models(test_session, LocalRoom)
    local, room = Local(test_db), str(uuid4())

    assert await local.document(room) == b""  # never created
    await local.create(room)
    await local.create(room)  # and again: nothing changes
    assert await local.document(room) == b""

    _, update = _typed("print(1)\n")
    await local.send(room, update)
    await local.send(room, update)  # the same update twice merges once
    assert _text(await local.document(room)) == "print(1)\n"


async def test_a_restart_never_looks_like_no_change(test_session: TestSession, test_db: Database):
    """A version is counted in the process, and a restart counts again from
    nothing: three writes before and three after must not read as the same."""
    await create_tables_for_models(test_session, LocalRoom)
    room = str(uuid4())
    before = Local(test_db)
    await before.create(room)
    for n in range(3):
        await before.send(room, _typed(f"before {n}\n")[1])
    heard_version = before.version(room)

    after = Local(test_db)  # the next process
    for n in range(3):
        await after.send(room, _typed(f"after {n}\n")[1])
    assert await after.watch({room: heard_version}, 0) == {room: after.version(room)}
    assert await after.watch({room: after.version(room)}, 0) == {}


async def test_a_local_room_nobody_created_refuses_a_write(test_session: TestSession, test_db: Database):
    await create_tables_for_models(test_session, LocalRoom)
    with pytest.raises(RoomNotFound):
        await Local(test_db).send(str(uuid4()), _typed("x")[1])


async def test_a_client_is_sent_only_what_it_lacks(test_session: TestSession, test_db: Database):
    await create_tables_for_models(test_session, LocalRoom)
    local, room = Local(test_db), str(uuid4())
    await local.create(room)
    mine, first = _typed("a")
    await local.send(room, first)

    _, theirs = _typed("b", Doc())  # somebody else, from their own document
    await local.send(room, theirs)

    missing, room_state = await local.since(room, mine.get_state())
    mine.apply_update(missing)
    assert str(mine["content"]) in ("ab", "ba")
    assert str(mine["content"]) == _text(await local.document(room))
    # The room's own state: measured against it, this client has nothing to
    # send. (Compared by what it means, not byte for byte: a state vector
    # lists its clients in no particular order.)
    assert mine.get_update(room_state) == b"\x00\x00"


async def test_updates_sent_at_once_all_land(test_session: TestSession, test_db: Database):
    await create_tables_for_models(test_session, LocalRoom)
    local, room = Local(test_db), str(uuid4())
    await local.create(room)
    updates = [_typed(f"{n}\n")[1] for n in range(8)]
    await asyncio.gather(*(local.send(room, update) for update in updates))
    assert sorted(_text(await local.document(room)).split()) == [str(n) for n in range(8)]


# -- the contract every service keeps -------------------------------------------------------
#
# Over the in-process `InMemory`, `Local` on the test database, and -- when
# `Y_SWEET_TEST_CONNECTION_STRING` names one (`ys://127.0.0.1:8080`, say) -- a
# real Y-Sweet server, and, when `LIVEBLOCKS_TEST_SECRET_KEY` is a project's
# secret key, Liveblocks itself, where it deletes the rooms it made. Without
# them those cases are not generated, rather than generated and skipped.

CONTRACTED = ["in-memory", "local"] + (
    ["y-sweet, live"] if os.environ.get("Y_SWEET_TEST_CONNECTION_STRING") else []
) + (
    ["liveblocks, live"] if os.environ.get("LIVEBLOCKS_TEST_SECRET_KEY") else []
)


class _TidyLiveblocks:
    """Liveblocks, and the rooms made there through this, which `tidy` deletes."""

    def __init__(self, secret: str) -> None:
        self._secret = secret
        self._blocks = Liveblocks(secret)
        self._made: set[str] = set()
        self.document, self.send = self._blocks.document, self._blocks.send

    async def create(self, room: str) -> None:
        self._made.add(room)
        await self._blocks.create(room)

    async def tidy(self) -> None:
        await self._blocks.aclose()
        async with httpx.AsyncClient(headers={"Authorization": f"Bearer {self._secret}"}) as client:
            for room in self._made:
                (await client.delete(f"https://api.liveblocks.io/v2/rooms/{room}")).raise_for_status()


@pytest.fixture(params=CONTRACTED)
async def service(request: pytest.FixtureRequest, test_session: TestSession, test_db: Database):
    if request.param == "in-memory":
        yield InMemory()
    elif request.param == "local":
        await create_tables_for_models(test_session, LocalRoom)
        yield Local(test_db)
    elif request.param == "liveblocks, live":
        blocks = _TidyLiveblocks(os.environ["LIVEBLOCKS_TEST_SECRET_KEY"])
        yield blocks
        await blocks.tidy()
    else:
        sweet = YSweet(os.environ["Y_SWEET_TEST_CONNECTION_STRING"])
        yield sweet
        await sweet.aclose()


async def test_every_service_keeps_the_same_contract(service: Any):
    room = str(uuid4())
    await service.create(room)
    await service.create(room)
    assert _text(await service.document(room)) == ""

    _, update = _typed("print(1)\n")
    await service.send(room, update)
    await service.send(room, update)
    assert _text(await service.document(room)) == "print(1)\n"

    others = [_typed(f"{n}\n", Doc())[1] for n in range(5)]
    await asyncio.gather(*(service.send(room, one) for one in others))
    lines = _text(await service.document(room)).split()
    assert sorted(lines) == sorted(["print(1)"] + [str(n) for n in range(5)])

    assert _text(await service.document(str(uuid4()))) == ""  # a room nobody made


# -- Y-Sweet: what it sends ---------------------------------------------------------------


def test_connection_strings_are_read_as_y_sweet_prints_them():
    assert parse_connection_string("ys://127.0.0.1:8080") == ("http://127.0.0.1:8080", None)
    assert parse_connection_string("yss://k3y@sweet.example.com") == ("https://sweet.example.com", "k3y")
    assert parse_connection_string("http://y-sweet:8080/") == ("http://y-sweet:8080", None)
    with pytest.raises(ValueError):
        parse_connection_string("redis://nope")


async def test_y_sweet_is_asked_as_its_api_says():
    requests: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path.endswith("/as-update"):
            return httpx.Response(200, content=b"\x00\x00")
        if request.url.path.endswith("/auth"):
            return httpx.Response(200, json={"url": "ws://localhost:8080/d/r1/ws", "docId": "r1"})
        return httpx.Response(200, json={})

    sweet = YSweet("ys://k3y@localhost:8080", transport=httpx.MockTransport(answer))
    await sweet.create("r1")
    assert await sweet.document("r1") == b""  # an empty document reads as nothing
    await sweet.send("r1", b"\x01\x02")
    assert (await sweet.token("r1"))["docId"] == "r1"

    create_request, read_request, send_request, auth_request = requests
    assert (create_request.method, str(create_request.url)) == ("POST", "http://localhost:8080/doc/new")
    assert json.loads(create_request.content) == {"docId": "r1"}
    assert (read_request.method, read_request.url.path) == ("GET", "/doc/r1/as-update")
    assert (send_request.method, send_request.url.path, send_request.content) == ("POST", "/doc/r1/update", b"\x01\x02")
    assert json.loads(auth_request.content) == {"authorization": "full"}
    assert all(r.headers["authorization"] == "Bearer k3y" for r in requests)
    await sweet.aclose()


# -- a room that can't be read is not an empty room ---------------------------------------


def _answering(status: int):
    def answer(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"error": "made up"})

    return httpx.MockTransport(answer)


def _services(status: int):
    return {
        "y-sweet": YSweet("ys://localhost:8080", transport=_answering(status)),
        "liveblocks": Liveblocks("sk_test", transport=_answering(status)),
    }


@pytest.mark.parametrize("service", ["y-sweet", "liveblocks"])
async def test_a_room_nobody_made_yet_reads_as_nothing(service: str):
    client = _services(404)[service]
    assert await client.document("r1") == b""
    await client.aclose()


@pytest.mark.parametrize("status", [401, 403, 429, 500, 502, 503])
@pytest.mark.parametrize("service", ["y-sweet", "liveblocks"])
async def test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty(service: str, status: int):
    """An empty read would be taken for an empty room: a carry built on it is
    sent to a room that holds the file's text, and the text is then there twice."""
    client = _services(status)[service]
    with pytest.raises((RuntimeError, ServiceAway), match=str(status)):
        await client.document("r1")
    await client.aclose()


@pytest.mark.parametrize("status", [429, 502, 503, 504])
@pytest.mark.parametrize("service", ["y-sweet", "liveblocks"])
async def test_a_service_that_was_asked_too_much_is_asked_again_later(service: str, status: int):
    """429 is a service that is away for a minute. As an error it was a 500 for
    whoever opened a file, and a member's typing handed over for it was dropped
    rather than kept."""
    client = _services(status)[service]
    for asked in (client.document("r1"), client.create("r1"), client.send("r1", b"\0\0")):
        with pytest.raises(ServiceAway, match=str(status)):
            await asked
    await client.aclose()


@pytest.mark.parametrize(("status", "for_good"), [(400, True), (413, True), (422, True), (401, False), (404, False), (500, False)])
@pytest.mark.parametrize("service", ["y-sweet", "liveblocks"])
async def test_only_an_update_it_will_never_take_is_refused_for_good(service: str, status: int, for_good: bool):
    """A wrong key or a room that is gone can be put right, and the update is
    kept until then (`Keeper.hand_over`)."""
    client = _services(status)[service]
    with pytest.raises(RuntimeError, match=str(status)) as raised:
        await client.send("r1", b"\0\0")
    assert isinstance(raised.value, RefusedUpdate) == for_good
    await client.aclose()


# -- Liveblocks: what it sends -------------------------------------------------------------


async def test_a_liveblocks_token_is_for_one_person_in_one_room():
    requests: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"token": "t0k3n"})

    blocks = Liveblocks("sk_test", transport=httpx.MockTransport(answer))
    assert await blocks.token("someone", "r1") == "t0k3n"

    [token_request] = requests
    assert (token_request.method, token_request.url.path) == ("POST", "/v2/authorize-user")
    assert json.loads(token_request.content) == {
        "userId": "someone",
        "userInfo": {},
        "permissions": {"r1": ["*:write"]},
    }
    await blocks.aclose()


# -- which service the environment chooses ------------------------------------------------


def test_none_is_the_default_in_development_and_tests(monkeypatch):
    monkeypatch.delenv("COLLABORATION", raising=False)
    for environment in ("development", "test"):
        monkeypatch.setenv("ENVIRONMENT", environment)
        assert read_collaboration_kind() == "none"


def test_a_deployment_must_name_a_service(monkeypatch):
    monkeypatch.delenv("COLLABORATION", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "production")
    with pytest.raises(RuntimeError, match="development only"):
        read_collaboration_kind()
    monkeypatch.delenv("ENVIRONMENT")
    with pytest.raises(RuntimeError, match="development only"):
        read_collaboration_kind()
    monkeypatch.setenv("COLLABORATION", "y-sweet")
    assert read_collaboration_kind() == "y-sweet"


def test_an_unknown_service_is_refused(monkeypatch):
    monkeypatch.setenv("COLLABORATION", "carrier-pigeon")
    with pytest.raises(RuntimeError, match="expected one of"):
        read_collaboration_kind()


def test_a_service_without_its_setting_is_refused(monkeypatch):
    """Said at once, by name, rather than as a failed request on the first open."""
    no_database: Any = None  # only `none` would use it
    monkeypatch.setenv("COLLABORATION", "y-sweet")
    monkeypatch.delenv("Y_SWEET_CONNECTION_STRING", raising=False)
    with pytest.raises(RuntimeError, match="needs Y_SWEET_CONNECTION_STRING"):
        from_environment(no_database)
    monkeypatch.setenv("COLLABORATION", "liveblocks")
    monkeypatch.delenv("LIVEBLOCKS_SECRET_KEY", raising=False)
    with pytest.raises(RuntimeError, match="needs LIVEBLOCKS_SECRET_KEY"):
        from_environment(no_database)
