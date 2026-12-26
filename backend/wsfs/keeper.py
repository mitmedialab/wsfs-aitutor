"""Keeping each entry's collaboration room in step with its file.

The seeding race the browsers used to run among themselves, moved to the one
place that has a lock to settle it with. `Keeper` decides, with `rooms.plan`;
`Files` and `Standings` are what it reads, so its tests need no database
(`__tests__/keeper.py`). `WsfsFiles` and `RememberedRooms` are the real ones.

THE FILE IS WHAT IS DURABLE, and the service only carries it. One that was
restarted may come back with a room as it was a while ago, with an empty one,
or with none, and says so to nobody. So a room is read before anybody joins it
(`check`), and what it lacks is put back from this host's own copy of it.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections import OrderedDict
from typing import Protocol, final
from uuid import UUID

from pycrdt import merge_updates
from sqlalchemy import bindparam
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.root import Database
from database.sqlmodel_utils.associations import get_id

from .collaboration import ICollaboration, Local, RefusedUpdate, UnreadableRoom
from .room_loss import (
    Kept,
    SentCarry,
    as_in_order,
    become_of,
    bring_forward,
    build_first_update,
    clients_of,
    covers,
    holds_all_of,
    is_within,
    put_back,
    seeding_client,
    state_of,
    state_of_both,
    text_in,
)
from .contract import Kind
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
    standing_of,
)
from .models import Entry, Head, Room, RoomCopy, TextContent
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

# How long, in seconds, a room's members have written nothing before its copy
# is taken. Also how long a room that seems to have gone back in time waits for
# whoever wrote last: a tab that is reconnecting brings the whole of it, as the
# same characters.
_QUIET = 5.0

# And how long, in seconds, the browser that stored a file last is waited for
# to bring its room the document it stored, while nobody else opens the file
# (`Keeper.is_whole`). A machine that is gone for longer has its text put back
# by what it says; back after that, it finds it there twice, which can be seen.
_AWAY = 120.0

# How often somebody joining looks at such a room again, `_QUIET / 5` apart.
_LOOKS = 10

# How long a room whose members never stop goes without a fresh copy.
_COPIED_WITHIN = 60.0

# Rooms copied at once: a class puts its pens down together.
_COPIES_AT_ONCE = 4

# How many of a file's versions a room is compared with when its copy is
# behind the file, and how much text they may come to. A copy is seconds
# behind, so this is far more than are left.
_OLDER = 200
_OLDER_CHARACTERS = 8_000_000

# How many times a change is worked out against a room that keeps moving while
# it is. The last is sent whatever the room did: it merges, as anybody's does.
_TRIES = 3


class Files(Protocol):
    """What the keeper reads of the files: their text now, and at a version."""

    async def now(self, entry: str) -> StoredFile | None:
        """What the file says, or None when it is not text a room can hold."""

    async def at(self, entry: str, version: str) -> str | None:
        """What the file said at this version, or None when there is no such text."""

    async def older(self, entry: str, version: str, most: int) -> list[StoredFile]:
        """The file as it was before this version, newest first."""
        ...


class Standings(Protocol):
    """What this host remembers about each room, across restarts."""

    async def standing(self, entry: str) -> tuple[bool, str | None]:
        """Whether the room has been created, and where its text stands."""
        ...

    async def remember(self, entry: str, base: str | None) -> None:
        """The room exists, and its text stands at `base` (None: nobody filled it)."""
        ...

    async def kept(self, entry: str) -> Kept | None:
        """The copy last kept of this room, or None."""
        ...

    async def keep(self, entry: str, copy: Kept) -> None:
        """Keep this copy of the room in place of the last."""
        ...


@final
class Keeper:
    """Keeps each entry's room saying what its file says. One per process.

    `ensure` is how a room is filled and brought up to date. `expect_own` and
    `stand_at` are how it hears that a member of the room wrote the file, from
    the transaction that lands the write (`main._commit`). `hand_over` puts a
    client's update in for it. Each entry is settled under its own lock, and
    a room is filled exactly once. `check` reads the room itself, and puts back
    what the service lost.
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

        NOT the same as the standing. A version is known here before its write
        commits (`expect_own`), and the standing moves after (`stand_at`), so
        a settle in between finds the file ahead of the room, by the room's
        own write. A client's note about a write (`note_stored`) can come
        later still, in any order. Carrying such a write puts the room's
        own typing in a second time, placed by matching text, which in a file
        of repeated lines lands mid-token. A file whose version is in here is
        never carried; the standing just moves to it.

        Held in memory only: after a restart a late note can still cost one
        carry, as it did before this existed. Bounded twice -- `_OWN`
        versions a room, `_ROOMS` rooms, the least recently written forgotten
        first -- so a room forgotten here is in the same place as after a
        restart, and only once nothing late is left to arrive for it.
        """
        self._written_at: dict[str, float] = {}
        """When a member of each room in `_own` last wrote, by this process's
        clock."""
        self._held_at: dict[str, tuple[str, bytes]] = {}
        """What a document held that had all a room's file said at a version,
        as a Yjs state vector, beside that version. It is the one a member's
        write was made from (`stand_at`), or the room itself as a write from
        outside was carried into it (`_note_carried`)."""
        self._stored_from: dict[str, str] = {}
        """The version for which `_held_at` is just what one browser's document
        held, the one that version was stored from: not put together with
        what was known before, nor read from the room."""
        self._partial: set[str] = set()
        """Versions in `_own` that were made from a document which lacked some
        of what the version before held (`_held_at`). The service had not
        brought its author's browser everything, and what such a version leaves
        out nobody need have deleted (`room_loss.as_in_order`)."""
        self._carried: dict[str, SentCarry] = {}
        """The write each room was last sent from outside, while its standing
        doesn't say so (`_finish_carry`). In memory only: a restart in the
        moment between the two still works it out a second time."""
        self._handed: dict[str, list[bytes]] = {}
        """What clients have handed over for each room (`hand_over`), until it is
        in it: behind a service that hangs, that can take minutes."""
        self._started = time.monotonic()
        self._copying: dict[str, asyncio.Task[None]] = {}
        """The copy each room is waiting for (`_copy_later`)."""
        self._copy_gate = asyncio.Semaphore(_COPIES_AT_ONCE)
        self._ever_copied: set[str] = set()
        """Rooms this process has seen a copy of (`_copy_the_first`)."""

    @property
    def collaboration(self) -> ICollaboration:
        """The service this keeper keeps rooms in, for the host's routes that
        mint a browser's token or (under `none`) carry its updates."""
        return self._collaboration

    async def ensure(self, entry: str) -> str | None:
        """Make this room say what the file says, and answer where it stands.

        Answers the version the room now stands at, or None when the file is
        not text a room can hold (bytes, or an entry not yet stored). Creates
        the room, fills it, or carries a write into it, as `rooms.plan` says.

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
            # Again, now that nobody else is settling: members may have written
            # while this waited, and moving the room to what the file said then
            # would put it back behind them (`test_a_settle_that_waited_its_turn_does_not_put_the_room_back`).
            file, base = await self._look(entry)
            if file is None:
                return None
            if base == file.version:
                return file.version
            await self._create_once(entry)
            await self._bring_to(entry, file, base)
        return await self._standing(entry)

    async def _look(self, entry: str) -> tuple[StoredFile | None, str | None]:
        """The file, and where the room stood all the while it was read.

        A member's write that lands during the read moves the room past what
        the read answers. Taken together, the two say that the file is ahead of
        the room, and the room was put back at the older of them: the next
        program's write was then carried from there, with the member's own.

        Somebody who never stops storing is not waited for: `_bring_to` sees
        that the room has moved."""
        base, file = await self._standing(entry), await self._files.now(entry)
        for _ in range(_TRIES):
            if (standing := await self._standing(entry)) == base:
                break
            base, file = standing, await self._files.now(entry)
        return file, base

    async def _bring_to(self, entry: str, file: StoredFile, base: str | None) -> None:
        """`file`, as it was read with the room standing at `base` (`_look`)."""
        if self._is_written_by_room(entry, file.version):
            if await self._standing(entry) != base:
                return  # a member stored since, which is the later of the two
            _log.warning("room %s: standing put back behind its own write %s; moved, not carried", entry, file.version)
            await self._move_base(entry, file.version)
        else:
            await self._settle(entry, file)

    async def check(self, entry: str) -> str | None:
        """Make this room hold everything its file says, by reading the room;
        answers as `ensure` does.

        For when somebody is about to join it. `ensure` goes by this host's
        record of where the room stands, which costs nothing and is right for
        as long as the service holds what it was given. A service that was
        restarted may not, and whoever joined would then be shown an older
        text, and store it over the newer one.

        NOTHING REMEMBERED ANSWERS THIS, whatever `ensure` may skip: a service
        that lost something is exactly when what is remembered is wrong
        (`test_a_room_remembered_as_current_is_read_all_the_same`).

        One read of the room, once per join and never per save. It waits for a
        room that seems to have gone back while somebody was writing in it
        (`_QUIET`), which is the only thing here that takes long, and is given
        up on when they never stop.
        """
        if not self._may_lose_rooms:
            return await self.ensure(entry)
        for looks in range(_LOOKS, 0, -1):
            async with self._alone_with(entry):
                if await self._check_alone(entry, patient=looks > 1):
                    break
            await asyncio.sleep(_QUIET / 5)
        return await self._standing(entry)

    async def is_whole(self, entry: str) -> bool:
        """Whether this room has all that its file says, for a member about to
        store what the room says over it. Asked when the two differ and that
        member typed nothing, so it is `check` once, without its wait.

        False while the browser that stored the file last has still to bring
        what it stored (`_AWAY`). Stored over then, the text would be gone from
        the file and never have been in the room, and the standing would move
        past it, so that nobody would put it back."""
        if not self._may_lose_rooms:
            _ = await self.ensure(entry)
            return True
        async with self._alone_with(entry):
            return await self._check_alone(entry, joining=False)

    @property
    def _may_lose_rooms(self) -> bool:
        """Not under `none`: its rooms are in the files' own database, so they
        are lost together or not at all, and a copy beside them is no use."""
        return not isinstance(self._collaboration, Local)

    async def _check_alone(self, entry: str, *, patient: bool = True, joining: bool = True) -> bool:
        """`check`, once and holding the entry's lock. False: ask again soon.

        Not `joining`: nobody is about to be shown the room (`is_whole`, taking
        a copy, and carrying a write in).

        Where it stands is asked of the table: a memory that says other than it
        leaves every write of the room's refused, since `service` goes by the
        table (`_is_known_to_its_room`), and nobody here with anything to do."""
        self.forget_standing(entry)
        file, base = await self._look(entry)
        if file is None:
            return True
        await self._create_once(entry)
        base = await self._finish_carry(entry, base)
        if base is not None and await self._make_whole(entry, base, file, patient=patient, joining=joining) is None:
            return False
        if base != file.version:
            await self._bring_to(entry, file, base)
        return True

    async def _make_whole(
        self, entry: str, base: str, file: StoredFile, *, patient: bool = True, joining: bool = True
    ) -> bytes | None:
        """The room's document, once it holds what the file said at `base`,
        where this host's record has it standing.

        FIRST BY WHAT IT WAS. The copy of the room holds the characters it had,
        so putting them back can say nothing twice, whoever else brings them.

        THEN, only where the copy is older than `base`, by what it says. A room
        that holds all of that text has lost nothing. One that does not may
        have gone back in time, or somebody may have deleted something a moment
        ago. This host knows what a document with all of that text held
        (`_held_at`), and a room that holds as much has had the text deleted.
        Without that, as after a restart, `room_loss.bring_forward` tells by
        the file's history. None, when `patient`, if a member wrote too recently
        to ask that: their tab is still there, or coming back, with all of it.
        None too, for as long as `_AWAY`, when nobody is `joining` and that
        document held more than the room does: the browser that has it brings
        the rest as the characters they are, and beside this host's own the
        text would be there twice.

        That the room says all of the text is not enough by itself: it is looked
        for letter by letter, and a line typed in place of a longer one can be
        spelled out in that (`_lacks_some`). Nor is what a document held: what
        somebody took out of it doesn't show there (`_lacks_a_deletion`)."""
        text = file.text if base == file.version else await self._files.at(entry, base)
        live = await self._read(entry)
        kept = await self._standings.kept(entry)
        if not clients_of(live):
            await self._collaboration.create(entry)  # it may have lost the room as well
            if kept is None and text:
                kept = Kept(version=base, document=build_first_update(text, entry=entry, version=base))
        if kept is not None:
            found = live
            live, lost = put_back(found, kept.document)
            if lost is not None:
                _log.warning("room %s: the service had lost some of what it held; put back", entry)
                try:
                    await self._collaboration.send(entry, lost)
                except RefusedUpdate as refused:
                    if text is None or not is_within(text, text_in(found)):
                        raise
                    # A room that says all its file does is no reason to keep
                    # anybody out. The copy stays as it is, with the rest.
                    _log.error("room %s: the service won't take what its copy has beside it: %r", entry, refused)
                    self._note_whole(entry, base, found)
                    return found
        if text is None:
            return live  # a base nobody can read says nothing about the room
        if self._lacks_some(entry, base, live, text, kept) and (handed := self._handed.get(entry)):
            # What is missing may be waiting its turn behind this. Put in by its
            # text instead, it would be there twice once that has its turn.
            for update in [*handed]:
                with contextlib.suppress(RuntimeError, ValueError):  # refused: its sender hears of it in its turn
                    await self._collaboration.send(entry, update)
            live = await self._read(entry)
        still_for = time.monotonic() - self._written_at.get(entry, self._started)
        if self._lacks_some(entry, base, live, text, kept):
            if kept is not None and kept.version == base:
                # It has held all of `text`, so somebody took out what is missing.
                self._note_whole(entry, base, live)
                return live
            stored_version, state = self._held_at.get(entry, (None, b""))
            if stored_version == base and holds_all_of(live, state):
                # Not kept: a copy holds all its version said (`Kept`). One that
                # didn't would take the old line out of a room that went back,
                # and hide that it lacks what was typed in its place.
                return live
            if stored_version == base and not joining and still_for < _AWAY:
                return None
            if patient and still_for < _QUIET:
                return None
            live = await self._bring_forward(entry, live, base, text)
            if not is_within(text, text_in(live)):
                return live
            _ = self._held_at.pop(entry, None)  # its text is there now, in other characters
        elif still_for < _AWAY and self._lacks_a_deletion(entry, base, live, text):
            return live if joining else None  # and not kept, as a room that has had it
        self._note_whole(entry, base, live)
        await self._keep(entry, base, live, kept)
        return live

    def _lacks_some(self, entry: str, base: str, live: bytes, text: str, kept: Kept | None) -> bool:
        """Whether the room, read as `live`, lacks some of `text`, its file's at
        `base`. Either it doesn't say it, or it says other text and hasn't got
        every character that the browser which stored `base` had. A copy taken
        at `base` is in the room by now, and had them."""
        said = text_in(live)
        if not is_within(text, said):
            return True
        if said == text or (kept is not None and kept.version == base):
            return False
        version, state = self._held_at.get(entry, (None, b""))
        return version == base and not holds_all_of(live, state)

    def _lacks_a_deletion(self, entry: str, base: str, live: bytes, text: str) -> bool:
        """Whether something that the author of `base` took out is still in the
        room, whose file no longer has it.

        A state vector counts what was typed, not what was deleted. So it is
        known only while nobody typed anything since: the room has the very
        characters their document had, and says more of them."""
        version, state = self._held_at.get(entry, (None, b""))
        return (
            version == base == self._stored_from.get(entry)
            and text_in(live) != text
            and holds_all_of(live, state)
            and covers(state, state_of(live))
        )

    def _note_whole(self, entry: str, base: str, live: bytes) -> None:
        """The room, read as `live`, has had all its file said at `base`. What
        the browser that stored `base` said it held is the better word: the
        room may say the same and still lack characters of that browser's."""
        if self._held_at.get(entry, (None, b""))[0] != base:
            self._held_at[entry] = (base, state_of(live))

    async def _note_carried(self, entry: str, since: str, version: str) -> None:
        """The write that made `version` was just carried into this room, which
        stood at `since`.

        What a room had to hold to have all of `since` is what it has to hold
        now, and what it was sent besides. Without this, a line deleted around
        the time a program wrote the file is missing at a version nobody's
        browser stored, and is put back as if the service had lost it
        (`test_a_line_deleted_as_a_program_writes_stays_deleted`).

        The room is read, since Y-Sweet gives what this host sends another
        client id. The write is in the room whether or not that works."""
        held = self._held_at.get(entry)
        if held is None or held[0] != since:
            return  # nobody knows that the room had all of `since`
        try:
            state = state_of_both(held[1], state_of(await self._collaboration.document(entry)))
        except Exception as problem:
            _log.warning("room %s: not read after a write was carried into it: %r", entry, problem)
            return
        if self._held_at.get(entry) == held and await self._standing(entry) == version:
            self._held_at[entry] = (version, state)

    async def _read(self, entry: str) -> bytes:
        """The room's document. One the service can't read any more is as good
        as lost: it goes on in a new room, which is empty, and is filled as a
        lost one is."""
        try:
            return await self._collaboration.document(entry)
        except UnreadableRoom as unreadable:
            await unreadable.begin_anew()
            return await self._collaboration.document(entry)

    async def _bring_forward(self, entry: str, live: bytes, base: str, text: str) -> bytes:
        said = text_in(live)
        most = min(_OLDER, _OLDER_CHARACTERS // max(len(text), 1) + 1)
        older = await self._files.older(entry, base, most)
        versions = [StoredFile(text=text, version=base), *older]
        should_say = await asyncio.to_thread(_judge, said, versions, frozenset(self._partial))
        if should_say == said:
            return live
        _log.warning("room %s: went back behind %s, and had no copy that new; brought forward by its text", entry, base)
        # In a thread, as `_make` does: a long text takes long.
        update = await asyncio.to_thread(build_carry_update, live, Change(before=said, after=should_say))
        await self._collaboration.send(entry, update)
        # Read, not put together here: Y-Sweet gives what this host writes
        # another client id, and a copy under the one it was sent with would be
        # put back beside it, as the same words again.
        return await self._collaboration.document(entry)

    async def _keep(self, entry: str, base: str, live: bytes, kept: Kept | None) -> None:
        """Keep `live`, which holds all the file said at `base`, unless what is
        kept already does. The seed alone is not kept: it can be made again."""
        if kept is None and clients_of(live) <= {seeding_client(entry, base)}:
            return
        if kept is None or kept.version != base or put_back(kept.document, live)[1] is not None:
            await self._standings.keep(entry, Kept(version=base, document=live))

    def _copy_later(self, entry: str) -> None:
        """Take a copy of this room once its members pause, or now if there is
        none yet.

        By a check, so a room the service has set back since is put right too.
        Nothing is awaited, and a room already waiting goes on waiting: this
        runs on every save."""
        if self._may_lose_rooms and entry not in self._copying:
            self._copying[entry] = asyncio.create_task(self._copy_when_quiet(entry))

    async def _copy_when_quiet(self, entry: str) -> None:
        latest = time.monotonic() + _COPIED_WITHIN
        copied_at = 0.0
        try:
            await self._copy_the_first(entry)
            # Again for a write that landed while its room was being copied.
            while copied_at <= (written_at := self._written_at.get(entry, self._started)):
                while (now := time.monotonic()) < min(written_at + _QUIET, latest):
                    await asyncio.sleep(min(written_at + _QUIET, latest) - now)
                    written_at = self._written_at.get(entry, self._started)
                copied_at, latest = time.monotonic(), time.monotonic() + _COPIED_WITHIN
                async with self._copy_gate, self._alone_with(entry):
                    _ = await self._check_alone(entry, joining=False)
        except Exception as problem:
            # The next write asks again, and so does whoever joins next.
            _log.warning("room %s: no copy could be taken: %r", entry, problem)
        finally:
            del self._copying[entry]

    async def _copy_the_first(self, entry: str) -> None:
        """A room with no copy, that a service lost before it wrote any of it
        down, can only be filled from the file's text. Every character in it is
        then another than the one a browser that had the file open holds, and
        once that is back the file says everything twice. So the first copy
        waits for nobody; what is typed after it is a few lines."""
        if entry not in self._ever_copied and await self._standings.kept(entry) is None:
            async with self._copy_gate, self._alone_with(entry):
                _ = await self._check_alone(entry, joining=False)
        self._ever_copied.add(entry)

    def is_known_to_stand_at(self, entry: str, version: str) -> bool:
        """Whether this process remembers the room, and at `version`. False is
        only "ask `ensure`"."""
        return self._room_states.get(entry) == (True, version)

    def _is_written_by_room(self, entry: str, version: str) -> bool:
        return version in self._own.get(entry, ())

    async def note_stored(self, entry: str, version: str) -> None:
        """A room member wrote the file, so the room already holds its text.

        Nothing is sent to the collaboration server. This is the whole
        saving: the alternative is every client that hears about the write
        asking it what the room contains, which this host already knows.

        For a note that arrives by itself, after the write, on its own route
        (`main.record_stored_version`), which this app's browser no longer
        calls. A write landing here says so before it commits (`expect_own`),
        moves the standing in its own transaction (`remember_base`), and then
        calls `stand_at`.
        """
        # Heard already, with the write itself: this is the member's own note
        # arriving after it, and other writes may have landed since.
        if self.expect_own(entry, version):
            self.stand_at(entry, version)
            await self._standings.remember(entry, version)

    def expect_own(self, entry: str, version: str) -> bool:
        """A member's write, about to commit: the room holds its text from the
        moment anybody can read it. False when it was known already.

        Told only once it had committed, a settle in between read the new
        version, did not know whose it was, and carried the room's own typing
        back into it. One that never commits costs nothing: no file is ever
        at it.
        """
        own = self._own.setdefault(entry, OrderedDict())
        self._own.move_to_end(entry)
        while len(self._own) > _ROOMS:
            forgotten, versions = self._own.popitem(last=False)
            self._partial.difference_update(versions)
            _ = self._written_at.pop(forgotten, None)
            _ = self._held_at.pop(forgotten, None)
            _ = self._stored_from.pop(forgotten, None)
        if version in own:
            return False
        own[version] = None
        while len(own) > _OWN:
            self._partial.discard(own.popitem(last=False)[0])
        return True

    def stand_at(self, entry: str, version: str, state: bytes | None = None) -> None:
        """This keeper's memory of a standing the caller has written down, and
        of what the document it was stored from held (`Write.room_state`).

        Nothing is awaited: a settle already reading the file must find the
        new standing the moment the write is visible
        (`test_a_settle_during_a_slow_note_finds_the_new_standing`). A member
        wrote, so the room exists.
        """
        self._room_states[entry] = (True, version)
        self._written_at[entry] = time.monotonic()
        _ = self._stored_from.pop(entry, None)
        if state is None:
            _ = self._held_at.pop(entry, None)
        else:
            _, before = self._held_at.get(entry, (None, b""))
            if not covers(state, before):
                self._partial.add(version)
                state = state_of_both(state, before)
            else:
                self._stored_from[entry] = version
            self._held_at[entry] = (version, state)
        self._copy_later(entry)

    def forget_standing(self, entry: str) -> None:
        """Ask the table again: what this process remembers may not be what it
        says, as when a commit failed, and may have landed all the same."""
        _ = self._room_states.pop(entry, None)

    async def _standing(self, entry: str) -> str | None:
        return (await self._recall(entry))[1]

    async def _recall(self, entry: str) -> tuple[bool, str | None]:
        if entry not in self._room_states:
            read = await self._standings.standing(entry)
            # Unless a member's write landed meanwhile (`stand_at`), which is later.
            return self._room_states.setdefault(entry, read)
        return self._room_states[entry]

    async def _move_base(self, entry: str, base: str | None) -> None:
        room_exists, _ = await self._recall(entry)
        self._room_states[entry] = (room_exists, base)
        try:
            await self._standings.remember(entry, base)
        except BaseException:
            self.forget_standing(entry)
            raise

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

        `RefusedUpdate` when the service will never take it. That is not kept:
        in the copy it would be sent, and refused, each time anybody opened the
        file (`test_an_update_the_service_refuses_shuts_nobody_out`).
        """
        waiting = self._handed.setdefault(entry, [])
        waiting.append(update)
        try:
            async with self._alone_with(entry):
                await self._create_once(entry)
                try:
                    try:
                        await self._collaboration.send(entry, update)
                    except RefusedUpdate:
                        raise
                    except RuntimeError:  # the service may have lost the room
                        await self._collaboration.create(entry)
                        await self._collaboration.send(entry, update)
                except RefusedUpdate:
                    raise
                except Exception as problem:
                    if not await self._keep_for_later(entry, update):
                        raise
                    _log.warning("room %s: the service is away (%r); a client's update is kept for it", entry, problem)
        finally:
            waiting.remove(update)
            if not waiting and self._handed.get(entry) is waiting:
                del self._handed[entry]

    async def _keep_for_later(self, entry: str, update: bytes) -> bool:
        """Put a client's update in this host's copy, for a service that is
        away; false when there is nothing to put it in. Whoever joins the room
        next puts it there (`check`), as the characters the client typed, so
        they are said once when the client's own connection comes back.

        A client sends its whole document, or what it holds beyond what the
        service had confirmed."""
        kept = already = await self._standings.kept(entry)
        if kept is None:
            base = await self._standing(entry)
            text = None if base is None else await self._files.at(entry, base)
            if base is None or text is None:
                return False
            # Nobody typed in this room before: it held its seed, and the
            # update is the whole of it or belongs on that.
            seed = build_first_update(text, entry=entry, version=base)
            if is_within(text, text_in(update)):
                kept = Kept(version=base, document=update)
            elif text_in(put_back(seed, update)[0]) != text:
                kept = Kept(version=base, document=seed)
            else:
                return False
        # Merged as updates, not in a document, which drops whatever follows
        # characters it hasn't got: the service may have confirmed some typing
        # that this copy is too old to have, and the client sends only the rest.
        # The room has the characters between when the copy is put back in it.
        document = merge_updates(kept.document, update)
        if already is None or document != already.document:
            await self._standings.keep(entry, Kept(version=kept.version, document=document))
        return True

    def _alone_with(self, entry: str) -> asyncio.Lock:
        """One entry at a time, and only against itself.

        A registry-wide lock would put every first open behind one round trip
        to the collaboration service.
        """
        return self._alone.setdefault(entry, asyncio.Lock())

    async def _create_once(self, entry: str) -> None:
        """Created there once, ever.

        Nothing here destroys a room, so this is remembered across restarts
        instead of being asked about again on the first file anybody opens
        (`test_a_room_is_created_once_ever_even_after_a_restart`). A room the
        service lost is found out by reading it (`_make_whole`).
        """
        room_exists, base = await self._recall(entry)
        if room_exists:
            return
        try:
            await self._collaboration.create(entry)
        except UnreadableRoom as unreadable:
            await unreadable.begin_anew()
            await self._collaboration.create(entry)
        _, base = self._room_states.get(entry, (True, base))  # as it stands by now
        self._room_states[entry] = (True, base)
        await self._standings.remember(entry, base)

    async def _finish_carry(self, entry: str, base: str | None, *, last: bool = False) -> str | None:
        """See what became of a write that was sent to this room and whose
        sending, or noting, failed. Answers where the room stands, `base` until now.

        A timeout, a 502 or a database that would not take the standing all
        leave the room perhaps with the write, and the standing behind it. Worked
        out again it is other characters, and only text that nobody touched
        since is recognized: a line of the tutor's that somebody had changed was
        there twice, and one they had deleted came back
        (`test_a_write_that_was_sent_and_not_heard_of_is_carried_once`).

        `last`: the room has all that can be put back in it (`_make_whole`), so
        what is not to be finished now is worked out again."""
        sent = self._carried.get(entry)
        if sent is None:
            return base
        if base == sent.since:
            fate = become_of(sent, await self._read(entry))
            if fate == "lost" and not last:
                return base
            if fate == "send again":
                try:
                    await self._collaboration.send(entry, sent.update)
                except RefusedUpdate:
                    del self._carried[entry]
                    raise
            if fate != "lost" and await self._standing(entry) == base:
                await self._move_base(entry, sent.version)
                await self._note_carried(entry, sent.since, sent.version)
        del self._carried[entry]
        return await self._standing(entry)

    async def _settle(self, entry: str, file: StoredFile) -> None:
        since = await self._finish_carry(entry, await self._standing(entry))
        live = None
        if since is not None and self._may_lose_rooms:
            live = await self._make_whole(entry, since, file, joining=False)
        if entry in self._carried:
            since, live = await self._finish_carry(entry, since, last=True), None
        if live is None:
            live = await self._read(entry)
        action = plan(standing_of(live, since), file)
        brought_to = await self._act(entry, action) or file.version
        # Unless the room stored something meanwhile, which stands: it is the
        # later of the two.
        if await self._standing(entry) == since:
            await self._move_base(entry, brought_to)
            _ = self._carried.pop(entry, None)
            if (
                isinstance(action, Carry)
                and since is not None
                and self._may_lose_rooms
                and not self._is_written_by_room(entry, brought_to)
            ):
                await self._note_carried(entry, since, brought_to)
        if not isinstance(action, Seed):
            self._copy_later(entry)

    async def _act(self, entry: str, action: Plan) -> str | None:
        """Do it. Answers the version the room was brought to, when that was
        read again on the way and so may be newer than the one planned for."""
        if isinstance(action, NothingToDo):
            return None
        if isinstance(action, Seed):
            await self._collaboration.send(
                entry, build_first_update(action.text, entry=entry, version=action.version)
            )
            return None
        if isinstance(action, Rebase):
            return None  # the room already says it; only this host had to be told
        if isinstance(action, Replacement):
            await self._replace(entry, action)
            return None
        return await self._carry(entry, action)

    async def _replace(self, entry: str, replacement: Replacement) -> None:
        """The room's own text, whatever it is, taken to the file's by a
        diff against the room as it stands now."""
        live = await self._collaboration.document(entry)
        room_text = standing_of(live, None).text
        _log.warning("room %s: held text this host never put there; replaced with the file's", entry)
        await self._make(entry, live, Change(before=room_text, after=replacement.text))

    async def _carry(self, entry: str, carry: Carry) -> str | None:
        """Built on the room as it stands NOW, re-read rather than remembered.

        A Yjs update computed against a stale document is dropped without a
        word, so the read that decided this cannot be the read it is built on.

        Answers the version it carried: the file is read again too, and a
        write that landed meanwhile goes in with the one planned for. Standing
        at the planned one, the room would be sent that write a second time
        (`test_a_write_landing_while_an_earlier_one_is_carried_is_carried_once`).
        """
        now = await self._files.now(entry)
        if now is None:
            return None
        if self._is_written_by_room(entry, now.version):
            return now.version  # stored by a member since: the room holds it
        before = await self._files.at(entry, carry.since)
        if before is None:
            return None  # a base nobody can read is not a change to carry
        _log.warning("room %s: carrying a write from %s to %s", entry, carry.since, now.version)
        live = await self._collaboration.document(entry)
        await self._make(entry, live, Change(before=before, after=now.text), carries=(carry.since, now.version))
        return now.version

    async def _make(
        self, entry: str, live: bytes, change: Change, *, carries: tuple[str, str] | None = None
    ) -> None:
        """`change`, made in the room, which was last read as `live`. `carries`:
        the two versions it is between, to be remembered as what was sent.

        WORKED OUT IN A THREAD, since a long file takes long enough that
        nobody else in the class would be answered meanwhile. So the room can
        move while it is. What is typed then is safe, because an update
        merges with whatever else reached the room; but it may be the very
        text this inserts, and that would be said twice. So the room is read
        again before anything is sent, and the change worked out again if it
        moved. That leaves what there always was: the time one request takes.
        """
        for look in range(1, _TRIES + 1):
            update = await asyncio.to_thread(self._decide_update, live, change)
            if update is None:
                return
            now = live if look == _TRIES else await self._collaboration.document(entry)
            if standing_of(now, None).text == standing_of(live, None).text:
                if carries is not None:
                    since, version = carries
                    self._carried[entry] = SentCarry(since=since, version=version, built_on=live, update=update)
                try:
                    await self._collaboration.send(entry, update)
                except RefusedUpdate:  # so it isn't there, and the next version may be shorter
                    _ = self._carried.pop(entry, None)
                    raise
                return
            live = now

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


def _judge(said: str, versions: list[StoredFile], partial: frozenset[str]) -> str:
    now, *older = as_in_order(versions, partial)
    return bring_forward(said, now, older)


async def remember_base(session: AsyncSession, entry: UUID, base: UUID | None) -> None:
    """The room exists, and its text stands at `base`; the caller commits.

    A room's own write calls this in the transaction that lands it, so the
    two are never apart: were the note to fail after the write's commit, no
    stream would hear of the write, and the room would be left behind it."""
    await session.exec(
        insert(Room)
        .values(id=get_id(), entry_id=entry, base=base)
        .on_conflict_do_update(index_elements=["entry_id"], set_={"base": base})
    )


@final
class RememberedRooms:
    """The room table, as the keeper wants it.

    Read through the keeper's own cache, so this is touched when a room is
    first asked about, when it moves, and whenever one is checked for somebody
    joining -- not on the path that repeats.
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
            await remember_base(session, UUID(entry), None if base is None else UUID(base))
            await session.commit()

    async def kept(self, entry: str) -> Kept | None:
        """See `Standings.kept`."""
        async with self._database.session() as session:
            row = (
                await session.exec(
                    select(RoomCopy.version, RoomCopy.document)
                    .join(Room, col(Room.id) == col(RoomCopy.room_id))
                    .where(col(Room.entry_id) == UUID(entry))
                )
            ).first()
        return None if row is None else Kept(version=str(row[0]), document=row[1])

    async def keep(self, entry: str, copy: Kept) -> None:
        """See `Standings.keep`. Nothing to keep it by without the room's row."""
        async with self._database.session() as session:
            room = await self._row(session, UUID(entry))
            if room is None:
                return
            kept = {"version": UUID(copy.version), "document": copy.document}
            await session.exec(
                insert(RoomCopy)
                .values(room_id=room.id, **kept)
                .on_conflict_do_update(index_elements=["room_id"], set_=kept)
            )
            await session.commit()

    async def _row(self, session: AsyncSession, entry: UUID) -> Room | None:
        return (
            await session.exec(select(Room).where(col(Room.entry_id) == entry))
        ).first()


_TEXT_NOW = select(col(Head.content_version), col(Head.content_position)).where(
    col(Head.entry_id) == bindparam("entry"), col(Head.content_kind) == Kind.TEXT
)
"""The write a file's text is at now; no row for bytes, a folder, or an entry
the server has not heard of."""


@final
class WsfsFiles:
    """What wsfs says a file holds, for a keeper that knows only entries."""

    def __init__(self, workspace_schema: Workspaces, database: Database) -> None:
        self._workspace_schema = workspace_schema
        self._database = database

    async def now(self, entry: str) -> StoredFile | None:
        """See `Files.now`. The version is the id of the write's transaction."""
        async with self._database.session() as session:
            head = (await session.execute(_TEXT_NOW, {"entry": UUID(entry)})).one_or_none()
            if head is None:
                return None
            text = await self._text_of(session, UUID(entry), head.content_position)
            return StoredFile(text=text, version=str(head.content_version))

    async def at(self, entry: str, version: str) -> str | None:
        """See `Files.at`."""
        async with self._database.session() as session:
            content = await self._content_row(session, UUID(entry), UUID(version))
            if content is None or not self._is_text(content):
                return None
            return await self._text_of(session, content.entry_id, content.position)

    async def older(self, entry: str, version: str, most: int) -> list[StoredFile]:
        """See `Files.older`. Newest first, so each folds from the one before."""
        async with self._database.session() as session:
            before = select(TextContent.position).where(col(TextContent.id) == UUID(version))
            rows = await session.exec(
                select(TextContent)
                .where(
                    col(TextContent.entry_id) == UUID(entry),
                    col(TextContent.position) < before.scalar_subquery(),
                )
                .order_by(col(TextContent.position).desc())
                .limit(most)
            )
            return [
                StoredFile(text=await self._text_of(session, row.entry_id, row.position), version=str(row.id))
                for row in rows.all()
            ]

    async def _content_row(self, session: AsyncSession, entry: UUID, version: UUID):
        workspace = await self._workspace_of(session, entry)
        if workspace is None:
            return None
        return await resolve_content(
            self._workspace_schema, session, workspace, entry, version
        )

    def _is_text(self, content: object) -> bool:
        return isinstance(content, TextContent)

    async def _text_of(self, session: AsyncSession, entry: UUID, position: int) -> str:
        """`read_committed` and not `at`, which is sound because its callers, all
        above, open their own session and none is inside a write.

        Worth doing because of how often this runs: `ensure` asks what the
        file holds BEFORE it checks whether the room already agrees, so the
        reconstruction happens on every settle -- and every client with the
        file open settles the room each time anybody saves. The version asked
        for is almost always the one this process reconstructed a moment ago
        for somebody else, or one write along from it.
        """
        return await self._workspace_schema.text.read_committed(session, entry, position)

    async def _workspace_of(self, session: AsyncSession, entry: UUID) -> UUID | None:
        """An entry belongs to exactly one workspace, so nobody need be told.

        None when the server has never heard of it, which is ordinary rather
        than exceptional: a client shows a file the moment it is asked for and
        opens its room straight away, so the room can be asked about before
        the create it belongs to has landed.
        """
        row = (await session.exec(select(Entry).where(col(Entry.id) == entry))).first()
        return None if row is None else row.workspace_id
