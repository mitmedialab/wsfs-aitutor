"""Rooms filled after `add_files` has answered, and the client that reaches them.

Two claims. Warming no longer happens inside the request, so a room can be
asked for -- by somebody opening the file -- before, during or after the
background fill: every one of those orders must leave the room holding the
file's text exactly once. And `Liveblocks` keeps one connection rather than
opening one per call, without changing a single request it makes.

No database and no network: the rooms are pycrdt documents held here, and the
collaboration server is an `httpx.MockTransport`.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from uuid import uuid4

import httpx
import pytest
from pycrdt import Doc, Text

from wsfs.collaboration.liveblocks import Liveblocks
from wsfs.keeper import Keeper
from wsfs.main import WARM_AHEAD_MOST_CHARS, worth_warming_ahead
from wsfs.contract import Type
from wsfs.place import Change, PlacementResult, PlacedEntry
from wsfs.rooms import CONTENT, StoredFile

TEXT = "def main():\n    return 1\n"


class _SlowRoom:
    """A collaboration service that takes its time, so calls overlap."""

    def __init__(self, delay: float = 0.02) -> None:
        self.doc: Doc[Any] = Doc()
        self.doc[CONTENT] = Text()
        self.create_count = 0
        self.send_count = 0
        self.delay = delay

    async def create(self, room: str) -> None:
        await asyncio.sleep(self.delay)
        self.create_count += 1

    async def document(self, room: str) -> bytes:
        await asyncio.sleep(self.delay)
        return self.doc.get_update()

    async def send(self, room: str, update: bytes) -> None:
        await asyncio.sleep(self.delay)
        self.send_count += 1
        self.doc.apply_update(update)

    def text(self) -> str:
        return str(self.doc[CONTENT])


class _File:
    async def now(self, entry: str) -> StoredFile | None:
        return StoredFile(text=TEXT, version="v1")

    async def at(self, entry: str, version: str) -> str | None:
        return TEXT if version == "v1" else None


class _Standings:
    def __init__(self) -> None:
        self.base: str | None = None
        self.created = False

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        await asyncio.sleep(0)
        return (self.created, self.base)

    async def remember(self, entry: str, base: str | None) -> None:
        self.created = True
        self.base = base


def _keeper(delay: float = 0.02) -> tuple[Keeper, _SlowRoom]:
    room = _SlowRoom(delay)
    return Keeper(collaboration=room, files=_File(), standings=_Standings()), room


# -- the orders an open and a background fill can arrive in ----------------------------


async def test_an_open_during_the_background_fill_waits_and_finds_it_done() -> None:
    keeper, room = _keeper()
    background = asyncio.create_task(keeper.ensure("e"))
    await asyncio.sleep(0.005)  # the fill is now inside its first call
    assert await keeper.ensure("e") == "v1"  # what `POST /rooms/{entry}` does
    assert await background == "v1"
    assert room.text() == TEXT
    assert (room.create_count, room.send_count) == (1, 1)


async def test_an_open_before_the_background_fill_fills_it_and_the_fill_does_nothing() -> None:
    keeper, room = _keeper()
    assert await keeper.ensure("e") == "v1"
    assert await keeper.ensure("e") == "v1"  # the background fill, arriving late
    assert room.text() == TEXT
    assert (room.create_count, room.send_count) == (1, 1)


async def test_many_opens_racing_the_fill_still_seed_exactly_once() -> None:
    """A shared workspace: several people open the file the moment it appears."""
    keeper, room = _keeper()
    answers = await asyncio.gather(*(keeper.ensure("e") for _ in range(12)))
    assert set(answers) == {"v1"}
    assert room.text() == TEXT  # not TEXT twice, which is what a lost race looks like
    assert (room.create_count, room.send_count) == (1, 1)


# -- which files are warmed ahead -------------------------------------------------------


def _placed(*entries: tuple[str, Type, Change]) -> PlacementResult:
    placement = PlacementResult(workspace=uuid4())
    for path, kind, change in entries:
        placement.entries.append(PlacedEntry(path, uuid4(), kind, change))
    return placement


def test_large_files_are_left_for_their_first_open() -> None:
    big = "x" * (WARM_AHEAD_MOST_CHARS + 1)
    edge = "x" * WARM_AHEAD_MOST_CHARS
    placement = _placed(
        ("pset.py", Type.FILE, Change.CREATED),
        ("data", Type.FOLDER, Change.CREATED),
        ("data/large.json", Type.FILE, Change.CREATED),
        ("data/edge.json", Type.FILE, Change.CREATED),
        ("same.py", Type.FILE, Change.UNCHANGED),
    )
    files = {
        "pset.py": TEXT,
        "data/large.json": big,
        "/data/edge.json": edge,  # spelled differently from how it was placed
        "same.py": TEXT,
    }
    by_path = {e.path: e.entry for e in placement.entries}
    assert worth_warming_ahead(placement, files) == [by_path["pset.py"], by_path["data/edge.json"]]


def test_a_written_file_is_still_warmed_so_its_room_is_told() -> None:
    placement = _placed(("pset.py", Type.FILE, Change.WRITTEN))
    assert worth_warming_ahead(placement, {"pset.py": TEXT}) == [placement.entries[0].entry]


# -- one kept connection ----------------------------------------------------------------


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.method == "GET" and request.url.path.endswith("/missing/ydoc-binary"):
            return httpx.Response(404)
        if request.method == "GET":
            return httpx.Response(200, content=b"doc-bytes")
        if request.url.path.endswith("/refused/ydoc"):
            return httpx.Response(403, text="nope")
        return httpx.Response(200, json={})


async def test_requests_are_unchanged_by_keeping_the_client() -> None:
    recorder = _Recorder()
    lb = Liveblocks("sk_test", transport=httpx.MockTransport(recorder))

    await lb.create("r1")
    assert await lb.document("r1") == b"doc-bytes"
    assert await lb.document("missing") == b""
    await lb.send("r1", b"\x00\x01")

    create_request, read_request, missing_request, send_request = recorder.requests
    assert str(create_request.url) == "https://api.liveblocks.io/v2/rooms?idempotent=true"
    assert create_request.method == "POST"
    assert json.loads(create_request.content) == {"id": "r1", "defaultAccesses": ["room:write"]}
    assert str(read_request.url) == "https://api.liveblocks.io/v2/rooms/r1/ydoc-binary"
    assert str(missing_request.url) == "https://api.liveblocks.io/v2/rooms/missing/ydoc-binary"
    assert send_request.method == "PUT"
    assert str(send_request.url) == "https://api.liveblocks.io/v2/rooms/r1/ydoc"
    assert send_request.content == b"\x00\x01"
    assert send_request.headers["content-type"] == "application/octet-stream"
    assert all(r.headers["authorization"] == "Bearer sk_test" for r in recorder.requests)
    await lb.aclose()


async def test_a_refusal_still_raises() -> None:
    lb = Liveblocks("sk_test", transport=httpx.MockTransport(_Recorder()))
    with pytest.raises(RuntimeError, match="403"):
        await lb.send("refused", b"")
    await lb.aclose()


async def test_one_client_serves_every_call_on_a_loop() -> None:
    lb = Liveblocks("sk_test", transport=httpx.MockTransport(_Recorder()))
    await lb.create("a")
    first = lb._connection()
    await asyncio.gather(*(lb.document(f"r{i}") for i in range(20)))
    assert lb._connection() is first
    await lb.aclose()


def test_a_new_event_loop_gets_a_new_client() -> None:
    """Built at import, used from whichever loop is running -- tests make many."""
    lb = Liveblocks("sk_test", transport=httpx.MockTransport(_Recorder()))

    async def which() -> httpx.AsyncClient:
        await lb.create("a")
        return lb._connection()

    first = asyncio.run(which())
    second = asyncio.run(which())
    assert first is not second
    assert not second.is_closed
