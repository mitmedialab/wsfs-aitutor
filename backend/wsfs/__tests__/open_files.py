"""A file that several browsers have open, for the tests to put through things.

THE BACKEND IS THE REAL ONE: its database, its unit of work (`main.apply_within`),
what it answers a browser that opens a file (`main.read_document`) and what it
says of every write (`contract.StreamEvent`). What stands in are the things
around it, which can then do whatever a test wants of them: the collaboration
services (their own APIs, answered from documents here), and the browser, which
is what `frontend/src/lib/workspace/room.svelte.ts` does, in a few lines.
"""

from __future__ import annotations

import json
from base64 import b64decode, b64encode
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any
from uuid import UUID

import httpx
import pytest
from pycrdt import Doc, TransactionEvent, merge_updates

from conftest import TestSession, TestStudent, TestWorkspace
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from sqlmodel import col, select, update
from wsfs import models as wsfs
from wsfs.backend import get_backend
from wsfs.collaboration import Liveblocks, Local, ServiceAway, YSweet, name_room
from wsfs.contract import (
    Acknowledgment,
    Create,
    Event,
    Refusal,
    Response,
    Save,
    StreamEvent,
    SubmittedRequest,
    TextBody,
    Write,
)
from wsfs.documents import CONTENT, open_document
from wsfs.main import apply_within, read_document
from wsfs.minted import mint
from wsfs.models import Type
from wsfs.service import Workspaces


def text_in(*updates: bytes) -> str:
    """The text of the document that `updates` make."""
    return str(open_document(*updates)[CONTENT])


class StubbedYSweet:
    """Y-Sweet's document API (0.9.1), answered from pycrdt documents here."""

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}
        self.damaged: set[str] = set()
        """Rooms whose stored file it can't read. Every request for one but its
        token is a 500 with nothing in it (measured against 0.9.1: a file cut
        short, emptied, or of random bytes)."""
        self.is_without_its_store = False
        """Then every room is, though it still answers that it is ready."""
        self.is_down = False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if self.is_down:
            raise httpx.ConnectError("All connection attempts failed", request=request)
        asked_for = json.loads(request.content)["docId"] if path == "/doc/new" else path.split("/")[2]
        if path.endswith("/auth"):
            return httpx.Response(200, json={"docId": asked_for, "url": f"ws://127.0.0.1:8080/d/{asked_for}/ws"})
        if self.is_without_its_store or asked_for in self.damaged:
            return httpx.Response(500)
        doc = self.rooms.setdefault(asked_for, Doc())
        if request.method == "POST" and path == "/doc/new":
            return httpx.Response(200, json={})
        if request.method == "GET" and path.endswith("/as-update"):
            return httpx.Response(200, content=doc.get_update())
        return httpx.Response(404)


class StubbedLiveblocks:
    """Liveblocks' REST API as it is documented, answered from pycrdt documents
    here. Unlike Y-Sweet it makes no room by being asked about one: reading or
    writing one it does not have is a 404."""

    def __init__(self) -> None:
        self.rooms: dict[str, Doc[Any]] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST" and path == "/v2/rooms":
            room = json.loads(request.content)["id"]
            self.rooms.setdefault(room, Doc())
            return httpx.Response(200, json={"type": "room", "id": room})
        if request.method == "POST" and path == "/v2/authorize-user":
            return httpx.Response(200, json={"token": "a token"})
        doc = self.rooms.get(path.split("/")[3])
        if doc is None:
            return httpx.Response(404, json={"error": "ROOM_NOT_FOUND", "message": "Room not found"})
        if request.method == "GET" and path.endswith("/ydoc-binary"):
            return httpx.Response(200, content=doc.get_update())
        return httpx.Response(404)


SERVICES = ("none", "y-sweet, stubbed", "liveblocks, stubbed")


def make_service(kind: str) -> tuple[Any, dict[str, Doc[Any]]]:
    """A service, and the rooms in it, which a test may change behind its back."""
    if kind == "none":
        local = Local()
        return local, local.rooms
    if kind == "y-sweet, stubbed":
        stub = StubbedYSweet()
        return YSweet("ys://127.0.0.1:8080", transport=httpx.MockTransport(stub)), stub.rooms
    stub = StubbedLiveblocks()
    return Liveblocks("sk_test", transport=httpx.MockTransport(stub)), stub.rooms


class Lost(Exception):
    """An answer that never came."""


class World:
    """One file, and everything that has a copy of it."""

    entry: UUID
    named: UUID
    """The document that whoever asked last was told the file has."""

    def __init__(self, workspace: UUID, user: UUID, service: Any, rooms: dict[str, Doc[Any]]) -> None:
        self.workspace, self.user, self.service, self.rooms = workspace, user, service, rooms
        self.away = False
        """The service can't be reached by anybody."""
        self.tabs: list[Browser] = []
        self.streams_lag = False
        """What the event stream says waits until a tab is told to `follow`."""
        self.restart_backend()

    def restart_backend(self) -> None:
        """It remembers nothing but what is in the database."""
        self.backend = replace(get_backend(), schema=Workspaces(), collaboration=self)

    # -- the service, as the backend reaches it --

    async def token(self, room: str, *, user: str, writable: bool = True) -> dict[str, Any]:
        self._reach()
        return await self.service.token(room, user=user, writable=writable)

    async def document(self, room: str) -> bytes:
        self._reach()
        return await self.service.document(room)

    def _reach(self) -> None:
        if self.away:
            raise ServiceAway("ConnectError")

    # -- what is asked of the backend --

    async def submit(self, request: SubmittedRequest, *, user: UUID | None = None, writable: bool = True) -> Response:
        async with self.backend.registry.visit(self.workspace) as controller:
            outcome = await controller.submit(
                lambda: apply_within(self.backend, controller, user or self.user, request, writable)
            )
        for committed in outcome.events:
            for tab in list(self.tabs):
                tab.told.append(committed.event)
                if not self.streams_lag:
                    await tab.follow()
        return outcome.response

    async def create_file(self, text: str) -> UUID:
        """The file, and its first version."""
        self.entry, version = mint(), mint()
        self.named = self.entry
        create = Create(transaction=version, id=self.entry, type=Type.FILE, name=f"{version}.py", content=TextBody(content=text))
        assert isinstance(await self.submit(create), Acknowledgment)
        return version

    async def read(self) -> tuple[UUID, str]:
        """The version the file is at, and what it says."""
        async with db.session() as session:
            node = await self.backend.schema.tree.node(session, self.workspace, self.entry)
            assert node is not None and node.content_version is not None
            text = await Workspaces().text.at(session, self.entry, node.content_position)
            return node.content_version, text

    async def text(self) -> str:
        return (await self.read())[1]

    async def text_at(self, version: UUID) -> str:
        async with db.session() as session:
            row = (await session.exec(select(wsfs.TextContent).where(col(wsfs.TextContent.id) == version))).one()
            return await Workspaces().text.at(session, self.entry, row.position)

    async def versions(self) -> list[tuple[UUID, str]]:
        """Every version there has been of the text, oldest first."""
        async with db.session() as session:
            rows = await session.exec(
                select(wsfs.TextContent)
                .where(col(wsfs.TextContent.entry_id) == self.entry)
                .order_by(col(wsfs.TextContent.position))
            )
            texts = Workspaces().text
            return [(row.id, await texts.at(session, self.entry, row.position)) for row in rows]

    async def refused(self) -> list[tuple[str, str]]:
        """What the author's history keeps of what was not taken: why, and the text."""
        from wsfs import refusals

        async with db.session() as session:
            rows = await session.exec(select(wsfs.RefusedText).where(col(wsfs.RefusedText.entry_id) == self.entry))
            return [(row.reason, await refusals.text_of(session, Workspaces().text, row)) for row in rows]

    async def make_the_document_again(self) -> None:
        """What is stored of it was damaged, which is found out by whoever is
        the first to need it after a restart."""
        async with db.session() as session:
            await session.exec(update(wsfs.DocumentPiece).values(update=b"x"))
            await session.commit()
        self.restart_backend()

    async def write(self, text: str, *, over: UUID | None = None) -> UUID:
        """A program, or the tutor, writes the whole file: what it says now
        with their change, or what it said at the version `over`."""
        version = mint()
        base = over or (await self.read())[0]
        answer = await self.submit(
            Write(transaction=version, id=self.entry, content_version=base, content=TextBody(content=text))
        )
        assert isinstance(answer, Acknowledgment), answer
        return version

    # -- the room, and what a service does to it --

    def room_of(self, document: UUID) -> str:
        return name_room(self.entry, document)

    @property
    def room(self) -> str:
        """The room of the file's document."""
        return self.room_of(self.named)

    def room_text(self) -> str:
        return text_in(self.on_disk())

    def on_disk(self) -> bytes:
        return self.rooms[self.room].get_update() if self.room in self.rooms else b""

    def go_back(self, to: bytes) -> None:
        self.rooms[self.room] = open_document(to)

    def lose_the_room(self) -> None:
        _ = self.rooms.pop(self.room, None)

    def blank_the_room(self) -> None:
        self.rooms[self.room] = Doc()

    def ways_to_lose_it(self, on_disk: bytes) -> list[Callable[[], None]]:
        return [self.lose_the_room, self.blank_the_room, lambda: self.go_back(on_disk)]


@dataclass
class Disk:
    """What one browser keeps on its machine: its copy of the file's document,
    the saves the backend hasn't acknowledged, and what it had of a document
    that the file no longer has."""

    document: UUID | None = None
    """Which one the tab that opens next takes for the file's."""
    copies: dict[UUID, list[bytes]] = field(default_factory=dict)
    queue: list[Save] = field(default_factory=list)
    drafts: list[str] = field(default_factory=list)
    """The author's history gets these (`Workspace.keep` in the frontend)."""


class Browser:
    """One tab with the file open."""

    def __init__(
        self, world: World, disk: Disk | None = None, *, user: UUID | None = None, writable: bool = True
    ) -> None:
        self.world, self.disk, self.user, self.writable = world, disk or Disk(), user, writable
        self.told: list[StreamEvent] = []
        """What the event stream brought and this tab has yet to act on."""
        self._is_from_the_file = False
        self.has_asked = False
        self._begin(self.disk.document)

    def _begin(self, document: UUID | None) -> None:
        """With this machine's copy of that document, if it has one."""
        self.document = self.disk.document = document
        self.unsaved: list[bytes] = []
        self.doc = open_document(*(self.disk.copies.get(document, []) if document else []))
        if document is not None:
            self.disk.copies[document] = [self.doc.get_update()]
        _ = self.doc.observe(self._note)

    async def open(self, *, asks: bool = True) -> "Browser":
        """Its own copy, then what the file's document has beyond it. The room
        is joined if it can be, and nothing waits for that. Unless it `asks`,
        the backend is slow to answer, and any of the copy may be unsaved."""
        self.world.tabs.append(self)
        if asks or self.document is None:
            await self.look()
        else:
            self.unsaved = [self.doc.get_update()]
        await self.join()
        return self

    def close(self) -> None:
        if self in self.world.tabs:
            self.world.tabs.remove(self)

    def _note(self, event: TransactionEvent) -> None:
        assert self.document is not None, "typed before it was known what the document is"
        self.disk.copies[self.document].append(event.update)
        if not self._is_from_the_file:
            self.unsaved.append(event.update)

    @contextmanager
    def _from_the_file(self) -> Iterator[None]:
        self._is_from_the_file = True
        try:
            yield
        finally:
            self._is_from_the_file = False

    async def look(self) -> None:
        """Asks the backend for what the document has and this doesn't, and
        then knows what this has and the document doesn't."""
        self.has_asked = True
        opened = await read_document(self.world.backend, self.world.workspace, self.world.entry, self.doc.get_state())
        assert opened is not None
        self.world.named = opened.document
        if self.document != opened.document:
            await self._go_on_in(opened.document)
            return
        with self._from_the_file():
            self.doc.apply_update(b64decode(opened.update))
        missing = self.doc.get_update(b64decode(opened.state))
        has_text = missing[0] != 0
        self.unsaved = [missing] if has_text or self.text() != await self.world.text_at(opened.version) else []

    async def _go_on_in(self, document: UUID) -> None:
        """The file has another document than this: none of its characters go
        there, and what it said that the file doesn't is kept beside it."""
        given_up, said = self.document, self.text()
        self._begin(document)
        await self.look()
        if given_up is None:
            return
        if self.writable and said != self.text():
            self.disk.drafts.append(said)
        self.disk.queue = [one for one in self.disk.queue if one.document != given_up]

    async def follow(self) -> None:
        """Acts on what the stream brought, and on the answer of a slow backend."""
        if not self.has_asked:
            await self.look()
        while self.told:
            event = self.told.pop(0)
            if event.type is not Event.WRITE:
                continue
            if event.update is None or event.document != self.document:
                await self.look()
                continue
            with self._from_the_file():
                self.doc.apply_update(b64decode(event.update))

    async def reconnect(self) -> None:
        """After its connection was lost: what the stream brought meanwhile
        never came, and the workspace is read again."""
        self.told.clear()
        await self.look()
        await self.join()

    async def join(self) -> None:
        try:
            _ = await self.world.token(self.world.room, user="somebody", writable=self.writable)
        except ServiceAway:
            return
        self.sync()

    def sync(self) -> None:
        """Everything goes both ways between it and the room; only to it, if
        it may not write."""
        if self.world.away:
            return
        assert self.document is not None
        room = self.world.rooms.setdefault(self.world.room_of(self.document), Doc())
        self.doc.apply_update(room.get_update())
        if self.writable:
            room.apply_update(self.doc.get_update())

    def text(self) -> str:
        return str(self.doc[CONTENT])

    def type(self, text: str, at: int | None = None) -> None:
        """`at`: a character's place, or the end."""
        said = self.text()
        self.doc[CONTENT].insert(len((said if at is None else said[:at]).encode()), text)

    def delete(self, text: str) -> None:
        said = self.text()
        at = len(said[: said.index(text)].encode())
        del self.doc[CONTENT][at : at + len(text.encode())]

    def replace(self, old: str, new: str) -> None:
        at = self.text().index(old)
        self.delete(old)
        self.type(new, at)

    def capture(self) -> None:
        """What was typed since the last save, as a save that waits its turn."""
        if self.unsaved:
            assert self.document is not None
            update = b64encode(merge_updates(*self.unsaved)).decode()
            self.disk.queue.append(self._save(self.document, update))
            self.unsaved = []

    def _save(self, document: UUID, update: str) -> Save:
        return Save(transaction=mint(), id=self.world.entry, document=document, update=update)

    async def save(self, *, hears: bool = True) -> None:
        """Everything typed, in order. `hears`: the last answer arrives."""
        self.capture()
        while self.disk.queue:
            first = self.disk.queue[0]
            answer = await self.world.submit(first, user=self.user)
            if not hears and len(self.disk.queue) == 1:
                raise Lost
            if not isinstance(answer, Acknowledgment):
                if answer.reason == Refusal.OTHER_DOCUMENT or first.document != self.document:
                    await self.look()
                    self.disk.queue = [one for one in self.disk.queue if one is not first]
                    continue
                assert answer.reason == Refusal.INCOMPLETE, answer
                await self.look()
                self.disk.queue = []
                self.capture()
                continue
            _ = self.disk.queue.pop(0)


async def make_world(session: TestSession, student: TestStudent, workspace: TestWorkspace, kind: str) -> World:
    await create_tables_for_models(session, *wsfs.TABLES)
    return World(workspace.id, student.id, *make_service(kind))


@pytest.fixture(params=SERVICES)
async def world(
    request: pytest.FixtureRequest, test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace
) -> World:
    return await make_world(test_session, test_student, test_workspace, request.param)
