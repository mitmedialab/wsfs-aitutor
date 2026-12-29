"""A file that several browsers have open, for the tests to put through things.

THE BACKEND IS THE REAL ONE: its database, its units of work, what it answers
the documents' host, and what it says of every write (`contract.StreamEvent`).
What stands in are the things around it, which can then do whatever a test wants
of them: the documents' host (`stand_in_host.py`), and the browser, which is what
`frontend/src/lib/workspace/room.svelte.ts` and `room-store.ts` do, in a few
lines.

EVERY TEXT ANYBODY SAVED IS NOTED (`World.sent`), whatever became of it, and
`World.check_what_was_sent` reads each back by its id.
"""

from __future__ import annotations

import asyncio
from base64 import b64decode, b64encode
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any
from uuid import UUID

import pytest
from fastapi import HTTPException
from pycrdt import Doc, TransactionEvent
from sqlmodel import col, select

from conftest import TestSession, TestStudent, TestWorkspace
from database.root import db
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs import refusals
from wsfs.backend import get_backend
from wsfs.contract import (
    Acknowledgment,
    Create,
    Event,
    OpenedDocument,
    Refusal,
    Response,
    Save,
    StreamEvent,
    SubmittedRequest,
    TextBody,
    Write,
)
from wsfs.controller import StreamItem
from wsfs.host import name_room
from wsfs.main import apply_within, open_document
from wsfs.minted import mint
from wsfs.models import Origin, RefusedText, TextContent, Type
from wsfs.resolve import resolve_content
from wsfs.service import Workspaces
from wsfs.spent import Reader
from wsfs.stream import CommittedEvent

from . import stand_in_host
from .stand_in_host import CONTENT, STAND_IN, StandInHost, build_seed, text_of


class Lost(Exception):
    """An answer that never came."""


class World:
    """One file, and everything that has a copy of it."""

    entry: UUID

    def __init__(self, workspace: UUID, user: UUID) -> None:
        self.workspace, self.user = workspace, user
        self.host: StandInHost = STAND_IN
        self.tabs: list[Browser] = []
        self.sent: dict[UUID, str] = {}
        """What was on the screen of whoever made each save, by its transaction."""
        self.streams_lag = False
        """What the event stream says waits until a tab is told to `follow`."""
        self.queue: asyncio.Queue[StreamItem] = asyncio.Queue()
        self.restart_backend()

    def restart_backend(self) -> None:
        """It remembers nothing but what is in the database."""
        self.backend = replace(get_backend(), schema=Workspaces())

    # -- what is asked of the backend --

    async def submit(self, request: SubmittedRequest, *, user: UUID | None = None, writable: bool = True) -> Response:
        """Answered once the host has done what it was told to."""
        if isinstance(request, Save):
            self.sent[request.transaction] = request.content
        async with self.backend.registry.visit(self.workspace) as controller:
            outcome = await controller.submit(
                lambda: apply_within(self.backend, controller, user or self.user, request, writable)
            )
        await self.backend.errands.wait_until_done()
        await self.tell()
        return outcome.response

    async def tell(self) -> None:
        """What the event stream has said since, to every tab."""
        while not self.queue.empty():
            item = self.queue.get_nowait()
            if not isinstance(item, CommittedEvent):
                continue  # what a watched file has come to, which is no change to a file
            for tab in self.tabs:
                tab.told.append(item.event)
        if not self.streams_lag:
            for tab in list(self.tabs):
                await tab.follow()

    async def create_file(self, text: str) -> UUID:
        """The file, and its first version."""
        self.entry, version = mint(), mint()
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

    async def document(self) -> UUID:
        """Which document the file has, or will have."""
        document = await self.find_document()
        assert document is not None
        return document

    async def find_document(self) -> UUID | None:
        """None when the file holds bytes."""
        async with db.session() as session:
            node = await self.backend.schema.tree.node(session, self.workspace, self.entry)
            assert node is not None and node.content_version is not None
            is_text = await session.get(TextContent, node.content_version) is not None
            return node.metadata.document or (node.content_version if is_text else None)

    async def content_version(self) -> UUID:
        """Of text or of bytes."""
        async with db.session() as session:
            node = await self.backend.schema.tree.node(session, self.workspace, self.entry)
            assert node is not None and node.content_version is not None
            return node.content_version

    async def stored(self) -> str:
        """What the document says, by what is stored of it and what waits for
        the host."""
        opened = await open_document(self.workspace, self.entry, self.user, self.backend)
        seed = [] if opened.seed is None else [build_seed(opened.document, opened.seed)]
        return text_of(stand_in_host.open_document(*seed, *map(b64decode, opened.updates)))

    async def versions(self) -> list[tuple[UUID, str]]:
        """Every version there has been of the text, oldest first."""
        async with db.session() as session:
            rows = await session.exec(
                select(TextContent).where(col(TextContent.entry_id) == self.entry).order_by(col(TextContent.position))
            )
            texts = Workspaces().text
            return [(row.id, await texts.at(session, self.entry, row.position)) for row in rows]

    async def beside(self) -> list[tuple[str, str]]:
        """What is kept beside the file: why, and the text."""
        async with db.session() as session:
            rows = await session.exec(
                select(RefusedText).where(col(RefusedText.entry_id) == self.entry).order_by(col(RefusedText.timestamp))
            )
            return [(row.reason, await refusals.text_of(session, Workspaces().text, row)) for row in rows]

    async def read_version(self, version: UUID, *, user: UUID | None = None, beside: bool = True) -> str:
        """By its id, as a snapshot or a history names it: what whoever asks
        sent under it, or the version of the file that it is. Not `beside`: as
        a page reads the version that the file is at."""
        schema, user = Workspaces(), user or self.user
        async with db.session() as session:
            if beside:
                applied = await session.get(TextContent, version)
                kept = await refusals.find_kept(session, RefusedText, self.workspace, [version], user)
                row = Reader(user=user).reads(
                    applied if applied is not None and applied.entry_id == self.entry else None,
                    kept.get((version, self.entry)),
                )
                assert row is not None, f"nothing is kept of {version}"
            else:
                try:
                    row = await resolve_content(schema, session, self.workspace, self.entry, version, user)
                except HTTPException as missing:
                    raise AssertionError(f"nothing is kept of {version}") from missing
            if isinstance(row, RefusedText):
                return await refusals.text_of(session, schema.text, row)
            assert isinstance(row, TextContent)
            return await schema.text.at(session, self.entry, row.position)

    async def check_what_was_sent(self) -> None:
        """RULE 1: each save reads back as what was on its author's screen."""
        for version, text in self.sent.items():
            assert await self.read_version(version) == text
        await self.check_whose_each_version_is()

    async def check_whose_each_version_is(self) -> None:
        """What the host put together is nobody's, and says so. Everything else
        has its author, and no save that anybody sent is said to be nobody's."""
        async with db.session() as session:
            rows = (await session.exec(select(TextContent).where(col(TextContent.entry_id) == self.entry))).all()
        for row in rows:
            assert row.origin is not None, row.id
            assert (row.user_id is None) is (row.origin is Origin.MERGE), (row.id, row.origin)
            assert row.user_id is not None or row.id not in self.sent, row.id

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

    # -- the room --

    async def room(self) -> str:
        return name_room(self.entry, await self.document())

    async def room_text(self) -> str:
        doc = await self.host.join(await self.room())
        assert doc is not None
        return text_of(doc)

    async def rest(self) -> None:
        """Nobody has typed for a while."""
        for room in list(self.host.rooms):
            if not self.host.is_away:
                _ = await self.host.store(room)
        await self.tell()


@dataclass
class Disk:
    """What one browser keeps on its machine: its copy of each document, which
    version that has all of, and the saves the backend hasn't answered."""

    document: UUID | None = None
    copies: dict[UUID, list[bytes]] = field(default_factory=dict)
    since: dict[UUID, UUID] = field(default_factory=dict)
    queue: list[Save] = field(default_factory=list)


class Browser:
    """One tab with the file open."""

    document: UUID
    since: UUID
    """The newest version of the file that the document here has all of."""

    def __init__(
        self, world: World, disk: Disk | None = None, *, user: UUID | None = None, writable: bool = True
    ) -> None:
        self.world, self.disk, self.writable = world, disk or Disk(), writable
        self.user = user or world.user
        self.told: list[StreamEvent] = []
        """What the event stream brought and this tab has yet to act on."""
        self.is_live = False
        """It is in the room."""
        self.has_unsent = False
        """Something was typed that the room hasn't got."""
        self._is_from_elsewhere = False
        self._connection: Doc[Any] | None = None

    async def open(self) -> "Browser":
        self.world.tabs.append(self)
        version, text = await self.world.read()
        await self._begin(await self.world.document(), version, text)
        return self

    async def _begin(self, document: UUID, version: UUID, text: str) -> None:
        """From this machine's copy, or as the document's seed where the file
        has none yet; and then all that anybody else has."""
        self.document = self.disk.document = document
        self.since = self.disk.since.get(document, document)
        self.has_unsaved = False
        """Something was typed since the last save."""
        copy = self.disk.copies.get(document)
        seed = [build_seed(document, text)] if version == document else []
        self.doc = stand_in_host.open_document(*(copy or seed))
        self.disk.copies[document] = [self.doc.get_update()]
        _ = self.doc.observe(self._note)
        self.known = b"\0" if copy else self.doc.get_state()
        """What the backend is known to have of the document. Of a copy, nobody
        noted which of it was ever saved."""
        self.had: dict[UUID, bytes] = {}
        """What each save that isn't answered yet had of it."""
        self.is_live = False
        if copy:
            self.has_unsaved = self.has_unsent = True
        await self.join()

    def close(self) -> None:
        if self in self.world.tabs:
            self.world.tabs.remove(self)

    def _note(self, event: TransactionEvent) -> None:
        self.disk.copies[self.document].append(event.update)
        if not self._is_from_elsewhere:
            self.has_unsaved = self.has_unsent = True

    @contextmanager
    def _from_elsewhere(self) -> Iterator[None]:
        self._is_from_elsewhere = True
        try:
            yield
        finally:
            self._is_from_elsewhere = False

    def _know(self, version: UUID) -> None:
        self.since = self.disk.since[self.document] = version

    async def join(self) -> None:
        """The room; or, when the host is away, what the backend has stored."""
        room = name_room(self.world.entry, self.document)
        version, _ = await self.world.read()
        self._connection = await self.world.host.join(room)
        self.is_live = self._connection is not None
        if self.is_live:
            self.sync()
            self._know(version)
            return
        await self.look()

    async def look(self) -> None:
        """What the backend has stored of the document."""
        opened = await self._open_stored()
        if opened.document != self.document:
            return await self._begin(opened.document, *await self.world.read())
        with self._from_elsewhere():
            if opened.seed is not None:
                self.doc.apply_update(build_seed(opened.document, opened.seed))
            for update in opened.updates:
                self.doc.apply_update(b64decode(update))
        self._know(opened.version)

    async def _open_stored(self) -> OpenedDocument:
        world = self.world
        return await open_document(world.workspace, world.entry, self.user, world.backend)

    def leave(self) -> None:
        """It loses the host."""
        self.is_live = False

    def sync(self) -> None:
        """Everything goes both ways between it and the room; only to it, if it
        may not write."""
        room = name_room(self.world.entry, self.document)
        host = self.world.host
        if not self.is_live or host.is_away or room not in host.rooms or host.rooms[room].doc is not self._connection:
            self.is_live = False  # or it was started again, and hung up
            return
        live = host.rooms[room].doc
        if self.writable:
            self.world.host.hear(room, self.doc.get_update(live.get_state()), self.user)
            self.has_unsent = False
        with self._from_elsewhere():
            self.doc.apply_update(live.get_update(self.doc.get_state()))

    async def follow(self) -> None:
        """Acts on what the stream brought."""
        while self.told:
            event = self.told.pop(0)
            if event.type is not Event.WRITE or event.transaction == self.since:
                continue
            if event.document != self.document:
                now = await self.world.find_document()
                if now not in (None, self.document):
                    await self._begin(now, *await self.world.read())
                    continue
            if self.is_live:
                self.sync()
            if self.is_live:
                self._know(event.transaction)
            elif event.document is not None:
                await self.look()

    async def reconnect(self) -> None:
        """After its connections were lost: what the stream brought meanwhile
        never came."""
        self.told.clear()
        if (document := await self.world.document()) != self.document:
            await self._begin(document, *await self.world.read())
        else:
            await self.join()

    def text(self) -> str:
        return text_of(self.doc)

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

    def capture(self) -> Save:
        """What is on screen, as a save that waits its turn, with all of the
        document that no answered save had."""
        update = self.doc.get_update(self.known) if self.has_unsaved else b"\0\0"
        save = Save(
            transaction=mint(),
            id=self.world.entry,
            document=self.document,
            content_version=self.since,
            content=self.text(),
            update=b64encode(update).decode(),
        )
        self.has_unsaved = False
        self.had[save.transaction] = self.doc.get_state()
        self.disk.queue.append(save)
        # The next one goes on from this.
        self._know(save.transaction)
        return save

    async def save(self, *, hears: bool = True) -> None:
        """Everything typed, in order. `hears`: the last answer arrives."""
        if self.has_unsaved:
            _ = self.capture()
        while self.disk.queue:
            first = self.disk.queue[0]
            answer = await self.world.submit(first, user=self.user, writable=self.writable)
            if not hears and len(self.disk.queue) == 1:
                raise Lost
            _ = self.disk.queue.pop(0)
            if isinstance(answer, Acknowledgment):
                if first.transaction in self.had:
                    self.known = self.had[first.transaction]
                if answer.draft and first.document == self.document:
                    await self.join()  # and so has what it hadn't seen
                continue
            if answer.reason == Refusal.OTHER_DOCUMENT and first.document == self.document:
                await self._begin(await self.world.document(), *await self.world.read())


async def make_world(session: TestSession, student: TestStudent, workspace: TestWorkspace) -> AsyncIterator[World]:
    await create_tables_for_models(session, *wsfs.TABLES)
    world = World(workspace.id, student.id)
    _ = await world.backend.registry.acquire_stream(workspace.id, world.queue)
    yield world
    await world.backend.registry.release_stream(workspace.id, world.queue)


@pytest.fixture
async def world(
    test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace
) -> AsyncIterator[World]:
    async for one in make_world(test_session, test_student, test_workspace):
        yield one
