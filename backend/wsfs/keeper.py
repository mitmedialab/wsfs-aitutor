"""Keeping each entry's collaboration room in step with its file.

The seeding race the browsers used to run among themselves, moved to the one
place that has a lock to settle it with. `Keeper` decides, with `rooms.plan`;
`Files` and `Standings` are what it reads, so its tests need no database
(`__tests__/keeper.py`). `WsfsFiles` and `RememberedRooms` are the real ones.
"""

from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from typing import Protocol, final
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.root import Database

from .collaboration import ICollaboration
from .rooms import (
    Carry,
    Change,
    StoredFile,
    Plan,
    Rebase,
    Replacement,
    Seed,
    NothingToDo,
    build_carry_update,
    plan,
    build_seed_update,
    standing_of,
)
from .models import Entry, Room, TextContent
from .resolve import resolve_content
from .service import Workspaces

_log = logging.getLogger(__name__)

# How many of a room's own writes are remembered, per room: far more than can
# land between one write and the late note about an earlier one -- which is
# seconds, the time an answer takes to come back.
_OWN = 64

# And for how many rooms: the ones written most recently. A late note comes
# seconds after its write, so a room that has fallen this far behind has
# nothing late left to arrive, and forgetting it costs what a restart does.
# Without a bound every file written to since the process started kept its
# versions until the next restart.
_ROOMS = 2_000


class Files(Protocol):
    """What the keeper reads of the files: their text now, and at a version."""

    async def now(self, entry: str) -> StoredFile | None:
        """What the file says, or None when it is not text a room can hold."""

    async def at(self, entry: str, version: str) -> str | None:
        """What the file said at this version, or None when there is no such text."""


class Standings(Protocol):
    """What this host remembers about each room, across restarts."""

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        """Whether the room has been created, and where its text stands."""
        ...

    async def remember(self, entry: str, base: str | None) -> None:
        """The room exists, and its text stands at `base` (None: nobody filled it)."""
        ...


@final
class Keeper:
    """Keeps each entry's room saying what its file says. One per process.

    `ensure` is how a room is filled and brought up to date; `note_stored` is how
    it hears that a member of the room wrote the file; `hand_over` puts a
    client's update in for it. Each entry is settled under its own lock, and
    a room is filled exactly once.
    """

    def __init__(
        self, *, collaboration: ICollaboration, files: Files, standings: Standings
    ) -> None:
        self._collaboration = collaboration
        self._files = files
        self._standings = standings
        self._alone: dict[str, asyncio.Lock] = {}
        self._room_states: dict[str, tuple[bool, str | None]] = {}
        """What `standings` last said, so the hot path asks nothing at all.

        THE WHOLE POINT. Every client with a file open asks this host to
        settle its room each time anybody saves -- so if answering meant a
        round trip to the collaboration server, one person typing would cost
        one per collaborator per save. It does not even cost a query: the
        table is the durable copy, this is the one that answers.
        """
        self._own: OrderedDict[str, OrderedDict[str, None]] = OrderedDict()
        """Versions a member of each room wrote: the room holds their text already.

        NOT the same as the standing. Members tell this host about their
        writes once the answer comes back, and answers come back in any order
        -- so the standing can be put back at v2 with the file already at v3,
        both written by the room. Carrying v3's change then puts the room's
        own typing in a second time, placed by matching text, which in a file
        of repeated lines lands mid-token. A file whose version is in here is
        never carried; the standing just moves to it.

        Held in memory only: after a restart a late note can still cost one
        carry, as it did before this existed. Bounded twice -- `_OWN`
        versions a room, `_ROOMS` rooms, the least recently written forgotten
        first -- so a room forgotten here is in the same place as after a
        restart, and only once nothing late is left to arrive for it.
        """


    @property
    def collaboration(self) -> ICollaboration:
        """The service this keeper keeps rooms in, for the host's routes that
        mint a browser's token or (under `none`) carry its updates."""
        return self._collaboration

    async def ensure(self, entry: str) -> str | None:
        """Make this room say what the file says, and answer where it stands.

        Answers the version the room now stands at, or None when the file is
        not text a room can hold (bytes, a deletion, an entry not yet
        stored). Creates the room, fills it, or carries a write into it, as
        `rooms.plan` says.

        Free when there is nothing to do: the common case by a wide margin,
        because the common reason to ask is that somebody just saved and every
        other client heard about it.
        """
        file = await self._files.now(entry)
        if file is None:
            return None
        if await self._standing(entry) == file.version:
            return file.version
        async with self._alone_with(entry):
            if await self._standing(entry) == file.version:
                return file.version
            await self._create_once(entry)
            if self._is_written_by_room(entry, file.version):
                _log.warning("room %s: standing put back behind its own write %s; moved, not carried", entry, file.version)
                await self._move_base(entry, file.version)
            else:
                await self._settle(entry, file)
        return await self._standing(entry)

    def _is_written_by_room(self, entry: str, version: str) -> bool:
        return version in self._own.get(entry, ())

    async def note_stored(self, entry: str, version: str) -> None:
        """A room member wrote the file, so the room already holds its text.

        Nothing is sent to the collaboration server. This is the whole
        saving: the alternative is every client that hears about the write
        asking it what the room contains, which this host already knows.

        The cache moves before anything is awaited: a settle already reading
        the file must find the new standing the moment the write is visible
        (`test_a_settle_during_a_slow_note_finds_the_new_standing`). A member
        wrote, so the room exists.
        """
        own = self._own.setdefault(entry, OrderedDict())
        self._own.move_to_end(entry)
        while len(self._own) > _ROOMS:
            self._own.popitem(last=False)
        if version in own:
            # Heard already, with the write itself: this is the member's own
            # note arriving after it, and other writes may have landed since.
            return
        own[version] = None
        own.move_to_end(version)
        while len(own) > _OWN:
            own.popitem(last=False)
        self._room_states[entry] = (True, version)
        await self._standings.remember(entry, version)

    async def _standing(self, entry: str) -> str | None:
        return (await self._recall(entry))[1]

    async def _recall(self, entry: str) -> tuple[bool, str | None]:
        if entry not in self._room_states:
            self._room_states[entry] = await self._standings.standing(entry)
        return self._room_states[entry]

    async def _move_base(self, entry: str, base: str | None) -> None:
        room_exists, _ = await self._recall(entry)
        self._room_states[entry] = (room_exists, base)
        await self._standings.remember(entry, base)

    async def hand_over(self, entry: str, update: bytes) -> None:
        """Put one client's own update into the room on its behalf.

        For a client that can reach THIS server but not the collaboration one.
        Its work would otherwise sit on its machine until that connection came
        back, which can be a long time and is not a good enough reason for
        nobody else to see it.

        Forwarded rather than interpreted. The update carries its own
        identities, so it merges exactly once however many routes it arrives
        by -- including the client's own connection when that returns. The
        room is created first if it has to be
        (`test_a_hand_over_to_a_room_nobody_opened_creates_it_first`).
        """
        async with self._alone_with(entry):
            await self._create_once(entry)
            await self._collaboration.send(entry, update)

    def _alone_with(self, entry: str) -> asyncio.Lock:
        """One entry at a time, and only against itself.

        A registry-wide lock would put every first open behind one round trip
        to the collaboration service.
        """
        return self._alone.setdefault(entry, asyncio.Lock())

    async def _create_once(self, entry: str) -> None:
        """Created there once, ever.

        Nothing here destroys a room, so this is a fact rather than a state --
        which is why it is remembered across restarts instead of being asked
        about again on the first file anybody opens
        (`test_a_room_is_created_once_ever_even_after_a_restart`).
        """
        room_exists, base = await self._recall(entry)
        if room_exists:
            return
        await self._collaboration.create(entry)
        self._room_states[entry] = (True, base)
        await self._standings.remember(entry, base)

    async def _settle(self, entry: str, file: StoredFile) -> None:
        room = standing_of(
            await self._collaboration.document(entry), await self._standing(entry)
        )
        await self._act(entry, plan(room, file))
        await self._move_base(entry, file.version)

    async def _act(self, entry: str, action: Plan) -> None:
        if isinstance(action, NothingToDo):
            return
        if isinstance(action, Seed):
            await self._collaboration.send(entry, build_seed_update(action.text))
            return
        if isinstance(action, Rebase):
            return  # the room already says it; only this host had to be told
        if isinstance(action, Replacement):
            await self._replace(entry, action)
            return
        await self._carry(entry, action)

    async def _replace(self, entry: str, replacement: Replacement) -> None:
        """The room's own text, whatever it is, taken to the file's by a
        diff against the room as it stands now."""
        live = await self._collaboration.document(entry)
        room_text = standing_of(live, None).text
        _log.warning("room %s: held text this host never put there; replaced with the file's", entry)
        update = self._decide_update(live, Change(before=room_text, after=replacement.text))
        if update is not None:
            await self._collaboration.send(entry, update)

    async def _carry(self, entry: str, carry: Carry) -> None:
        """Built on the room as it stands NOW, re-read rather than remembered.

        A Yjs update computed against a stale document is dropped without a
        word, so the read that decided this cannot be the read it is built on.
        """
        now = await self._files.now(entry)
        if now is None:
            return
        before = await self._files.at(entry, carry.since)
        if before is None:
            return  # a base nobody can read is not a change to carry
        _log.warning("room %s: carrying a write from %s to %s", entry, carry.since, now.version)
        change = Change(before=before, after=now.text)
        live = await self._collaboration.document(entry)
        update = self._decide_update(live, change)
        if update is not None:
            await self._collaboration.send(entry, update)

    def _decide_update(self, live: bytes, change: Change) -> bytes | None:
        """What to send, decided against the read it is built on.

        The decision was taken on an EARLIER read, and a room that caught up in
        between already holds what this was going to insert. A CRDT cannot
        notice that two inserts say the same thing, so the question is asked
        once more, here. See
        `test_a_room_that_catches_up_while_a_carry_is_built_is_sent_nothing`.
        """
        if standing_of(live, None).text == change.after:
            return None
        return build_carry_update(live, change)


@final
class RememberedRooms:
    """The room table, as the keeper wants it.

    Read through the keeper's own cache, so this is touched when a room is
    first asked about and when it moves -- not on the path that repeats.
    """

    def __init__(self, database: Database) -> None:
        self._database = database

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        """See `Standings.standing`. No row: never created."""
        async with self._database.session() as session:
            row = await self._row(session, UUID(entry))
            if row is None:
                return (False, None)
            return (True, None if row.base is None else str(row.base))

    async def remember(self, entry: str, base: str | None) -> None:
        """See `Standings.remember`. Makes the row if there is none."""
        async with self._database.session() as session:
            row = await self._row(session, UUID(entry))
            if row is None:
                row = Room(entry_id=UUID(entry), base=None)
            row.base = None if base is None else UUID(base)
            session.add(row)
            await session.commit()

    async def _row(self, session: AsyncSession, entry: UUID) -> Room | None:
        return (
            await session.exec(select(Room).where(col(Room.entry_id) == entry))
        ).first()


@final
class WsfsFiles:
    """What wsfs says a file holds, for a keeper that knows only entries."""

    def __init__(self, workspace_schema: Workspaces, database: Database) -> None:
        self._workspace_schema = workspace_schema
        self._database = database

    async def now(self, entry: str) -> StoredFile | None:
        """See `Files.now`. The version is the id of the write's transaction."""
        async with self._database.session() as session:
            content = await self._content_row(session, UUID(entry))
            if content is None:
                return None
            if not self._is_text(content):
                return None
            return StoredFile(text=await self._text_of(session, content), version=str(content.id))

    async def at(self, entry: str, version: str) -> str | None:
        """See `Files.at`."""
        async with self._database.session() as session:
            content = await self._content_row(session, UUID(entry), UUID(version))
            if content is None or not self._is_text(content):
                return None
            return await self._text_of(session, content)

    async def _content_row(
        self, session: AsyncSession, entry: UUID, version: UUID | None = None
    ):
        workspace = await self._workspace_of(session, entry)
        if workspace is None:
            return None
        return await resolve_content(
            self._workspace_schema, session, workspace, entry, version
        )

    def _is_text(self, content: object) -> bool:
        return isinstance(content, TextContent)

    async def _text_of(self, session: AsyncSession, content) -> str:
        """`read_committed` and not `at`, which is sound because BOTH callers open
        their own session above and neither is inside a write.

        Worth doing because of how often this runs: `ensure` asks what the
        file holds BEFORE it checks whether the room already agrees, so the
        reconstruction happens on every settle -- and every client with the
        file open settles the room each time anybody saves. The version asked
        for is almost always the one this process reconstructed a moment ago
        for somebody else, or one write along from it.
        """
        return await self._workspace_schema.text.read_committed(
            session, content.entry_id, content.position
        )

    async def _workspace_of(self, session: AsyncSession, entry: UUID) -> UUID | None:
        """An entry belongs to exactly one workspace, so nobody need be told.

        None when the server has never heard of it, which is ordinary rather
        than exceptional: a client shows a file the moment it is asked for and
        opens its room straight away, so the room can be asked about before
        the create it belongs to has landed.
        """
        row = (await session.exec(select(Entry).where(col(Entry.id) == entry))).first()
        return None if row is None else row.workspace_id
