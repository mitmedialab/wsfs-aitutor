"""The collaboration services, each as this backend asks it.

`Local` (what `COLLABORATION=none` uses); `YSweet` and `Liveblocks` against a
recorder, for the shape of what they send, and against the real thing where
there is one to ask; `read_collaboration_kind` and `from_environment` for what
the environment may and may not ask for.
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

from wsfs.collaboration import (
    Liveblocks,
    Local,
    ServiceAway,
    YSweet,
    read_collaboration_kind,
    from_environment,
)
from wsfs.collaboration.ysweet import parse_connection_string
from wsfs.documents import open_document


def _typed(text: str, doc: Doc | None = None) -> tuple[Doc, bytes]:
    doc = doc or open_document()
    before = doc.get_state()
    doc["content"] += text
    return doc, doc.get_update(before)


def _text(update: bytes) -> str:
    doc = Doc()
    doc["content"] = Text()
    if update:
        doc.apply_update(update)
    return str(doc["content"])


# -- Local: the rooms this backend keeps itself, in memory -------------------------------


async def test_a_local_room_reads_empty_until_written():
    local, room = Local(), str(uuid4())
    assert await local.document(room) == b""
    _, update = _typed("print(1)\n")
    await local.send(room, update)
    await local.send(room, update)  # the same update twice merges once
    assert _text(await local.document(room)) == "print(1)\n"


async def test_a_restart_never_looks_like_no_change():
    """A version is counted in the process, and a restart counts again from
    nothing: three writes before and three after must not read as the same."""
    room = str(uuid4())
    before = Local()
    for n in range(3):
        await before.send(room, _typed(f"before {n}\n")[1])
    heard_version = before.version(room)

    after = Local()  # the next process
    assert await after.watch({room: heard_version}, 0) == {room: after.version(room)}
    for n in range(3):
        await after.send(room, _typed(f"after {n}\n")[1])
    assert await after.watch({room: heard_version}, 0) == {room: after.version(room)}
    assert await after.watch({room: after.version(room)}, 0) == {}


async def test_a_client_is_sent_only_what_it_lacks():
    local, room = Local(), str(uuid4())
    mine, first = _typed("a")
    await local.send(room, first)

    _, theirs = _typed("b", open_document())  # somebody else, from their own document
    await local.send(room, theirs)

    missing, room_state = await local.since(room, mine.get_state())
    mine.apply_update(missing)
    assert str(mine["content"]) in ("ab", "ba")
    assert str(mine["content"]) == _text(await local.document(room))
    # The room's own state: measured against it, this client has nothing to
    # send. (Compared by what it means, not byte for byte: a state vector
    # lists its clients in no particular order.)
    assert mine.get_update(room_state) == b"\x00\x00"

    # A room nobody has written to, or that a restart forgot, lacks all of it.
    missing, room_state = await local.since(str(uuid4()), mine.get_state())
    assert _text(missing) == "" and _text(mine.get_update(room_state)) == str(mine["content"])


# -- the real services ---------------------------------------------------------------------


@pytest.mark.skipif("Y_SWEET_TEST_CONNECTION_STRING" not in os.environ, reason="names no Y-Sweet server")
async def test_a_real_y_sweet_makes_a_room_and_says_what_it_holds():
    """`ys://127.0.0.1:8080`, say."""
    sweet, room = YSweet(os.environ["Y_SWEET_TEST_CONNECTION_STRING"]), str(uuid4())
    for _ in range(2):
        assert (await sweet.token(room, user="somebody"))["client_token"]["docId"] == room
    assert await sweet.document(room) == b"" == await sweet.document(str(uuid4()))
    (await sweet._connection().post(f"/doc/{room}/update", content=_typed("x")[1])).raise_for_status()
    assert _text(await sweet.document(room)) == "x"
    await sweet.aclose()


@pytest.mark.skipif("LIVEBLOCKS_TEST_SECRET_KEY" not in os.environ, reason="no project to ask")
async def test_liveblocks_itself_makes_a_room_and_says_what_it_holds():
    """The key is a project's for tests, and the room is deleted afterwards."""
    blocks, room = Liveblocks(os.environ["LIVEBLOCKS_TEST_SECRET_KEY"]), str(uuid4())
    try:
        for _ in range(2):
            assert (await blocks.token(room, user="somebody"))["token"]
        assert _text(await blocks.document(room)) == "" == _text(await blocks.document(str(uuid4())))
        (await blocks._ask("PUT", f"/v2/rooms/{room}/ydoc", content=_typed("x")[1])).raise_for_status()
        assert _text(await blocks.document(room)) == "x"
    finally:
        (await blocks._ask("DELETE", f"/v2/rooms/{room}")).raise_for_status()
        await blocks.aclose()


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
    assert await sweet.document("r1") == b""  # an empty document reads as nothing
    assert (await sweet.token("r1", user="somebody"))["client_token"]["docId"] == "r1"
    _ = await sweet.token("r1", user="somebody", writable=False)

    read_request, create_request, auth_request, _, read_only_request = requests
    assert (read_request.method, str(read_request.url)) == ("GET", "http://localhost:8080/doc/r1/as-update")
    assert (create_request.method, create_request.url.path) == ("POST", "/doc/new")
    assert json.loads(create_request.content) == {"docId": "r1"}
    assert (auth_request.method, auth_request.url.path) == ("POST", "/doc/r1/auth")
    assert json.loads(auth_request.content) == {"authorization": "full"}
    assert json.loads(read_only_request.content) == {"authorization": "read-only"}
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
    """An empty read would be taken for an empty room, and a write made without
    what somebody is typing there."""
    client = _services(status)[service]
    with pytest.raises((RuntimeError, ServiceAway), match=str(status)):
        await client.document("r1")
    await client.aclose()


@pytest.mark.parametrize("status", [429, 502, 503, 504])
@pytest.mark.parametrize("service", ["y-sweet", "liveblocks"])
async def test_a_service_that_was_asked_too_much_is_asked_again_later(service: str, status: int):
    """429 is a service that is away for a minute. As an error it was a 500 for
    whoever opened a file."""
    client = _services(status)[service]
    for asked in (client.document("r1"), client.token("r1", user="somebody")):
        with pytest.raises(ServiceAway, match=str(status)):
            await asked
    await client.aclose()


# -- Liveblocks: what it sends -------------------------------------------------------------


async def test_liveblocks_is_asked_as_its_api_says():
    requests: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, content=b"doc-bytes") if request.method == "GET" else httpx.Response(200, json={"token": "t0k3n"})

    blocks = Liveblocks("sk_test", transport=httpx.MockTransport(answer))
    assert await blocks.token("r1", user="someone") == {"token": "t0k3n"}
    assert await blocks.document("r1") == b"doc-bytes"

    create_request, token_request, read_request = requests
    assert (create_request.method, str(create_request.url)) == ("POST", "https://api.liveblocks.io/v2/rooms?idempotent=true")
    assert json.loads(create_request.content) == {"id": "r1", "defaultAccesses": []}, "nobody gets in without a token"
    assert (token_request.method, token_request.url.path) == ("POST", "/v2/authorize-user")
    assert json.loads(token_request.content) == {
        "userId": "someone",
        "userInfo": {},
        "permissions": {"r1": ["*:write"]},
    }
    assert str(read_request.url) == "https://api.liveblocks.io/v2/rooms/r1/ydoc-binary"
    assert all(r.headers["authorization"] == "Bearer sk_test" for r in requests)
    await blocks.aclose()


def test_one_client_serves_every_call_on_an_event_loop_and_the_next_loop_gets_its_own():
    """Built once, used from whichever loop is running: tests make many."""
    blocks = Liveblocks("sk_test", transport=_answering(200))

    async def ask() -> httpx.AsyncClient:
        first = blocks._connection()
        await asyncio.gather(*(blocks.document(f"r{i}") for i in range(20)))
        assert blocks._connection() is first
        return first

    first, second = asyncio.run(ask()), asyncio.run(ask())
    assert first is not second and not second.is_closed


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
    no_database: Any = None  # nothing is read yet
    monkeypatch.setenv("COLLABORATION", "y-sweet")
    monkeypatch.delenv("Y_SWEET_CONNECTION_STRING", raising=False)
    with pytest.raises(RuntimeError, match="needs Y_SWEET_CONNECTION_STRING"):
        from_environment(no_database)
    monkeypatch.setenv("COLLABORATION", "liveblocks")
    monkeypatch.delenv("LIVEBLOCKS_SECRET_KEY", raising=False)
    with pytest.raises(RuntimeError, match="needs LIVEBLOCKS_SECRET_KEY"):
        from_environment(no_database)
