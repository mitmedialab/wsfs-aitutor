"""An entry's text at a write, reconstructed from its chain of deltas.

The chain is anchored by the text cache, which holds the text as of the newest
write: reading current content folds nothing, and reading an older one walks
backwards by inverting the few deltas in between. A file nobody has written
since it was created has no cache row: its chain folds from the empty text,
through one delta.

A CREATE'S TEXT IS STORED ONCE, in `SharedText`, however many files are
created with it (`store_shared_text`). Its version row names the text by digest and holds
an empty delta; the chain reads that row as the insert of the text
(`unseed`), the delta it would otherwise hold. So folding, inverting and
validating a chain are the same whichever way its first write was stored.

READS OF COMMITTED WRITES go through `read_committed` rather than `at`, and are
remembered in this process. That is what keeps a client replaying a backlog
cheap: a stream reconnect asks for every version an entry passed through, and
walking back to each of them from the newest is quadratic in the length of the
chain. Folding each one from the nearest version already in hand is linear.

NO TEXT IS ANSWERED THAT DOESN'T MEASURE WHAT WAS WRITTEN. Every version row
says how many bytes its text was, and what is folded is held to that. A delta
gone bad cuts a chain in two, and each half still reads from its own end: the
newest text, or the empty one. In a file found damaged a version is answered
when one end reaches it, or both agree; anything else is `DamagedText`. A cache
row that measures wrong is passed over, and the next write replaces it. A delta
that fits, keeps every length and is still wrong can go unnoticed here:
`scripts/check_history.py` finds it.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from collections import OrderedDict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import final
from uuid import UUID, uuid4

from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .diff import Delta, apply_deltas, recover_base
from .models import SharedText, TextContent, TextContentCache

_log = logging.getLogger(__name__)

BEFORE_ANY_WRITE = 0

REMEMBERED_CHARACTERS = 64 * 1024 * 1024
"""How much reconstructed text one process keeps, counted in CHARACTERS.

Counted in characters and not in entries because what runs a process out of
memory is one large file kept at many versions, not many files kept at one.
"""

FOLD_IN_A_THREAD_ABOVE = 64 * 1024
"""Character-operations past which a fold is handed to a thread.

Applying one delta rebuilds the whole text, so a fold costs about
`len(text) * len(deltas)` -- and it is pure Python with no `await` in it, so
until it finishes the event loop cannot run, cannot answer anything else, and
cannot return a single database connection to the pool.

A thread does not make it faster: the GIL means only one of these runs at a
time either way. It makes it INTERRUPTIBLE -- the interpreter switches threads
every few milliseconds, so a fold that would have stalled everything for a
second is instead spread across the work it used to block. Below the threshold
that trade is a loss: the handoff costs more than the fold does, and the
common read -- the newest version, which folds nothing at all -- never gets
here.
"""

WALK_WITHOUT_CHECKING_THE_ANCHOR = 8
"""How far a remembered version may be before the anchor is fetched to compare.

Folding from the nearest version in hand is only a win when it IS the nearest.
A process holding one old version and asked for the newest would otherwise
walk the whole chain rather than spend one query on the anchor it could have
started from. Past this many writes, that query is worth it.
"""


class DamagedText(Exception):
    """A stored text that does not read back as the text that was stored.

    Raised rather than answered: a wrong text looks like any other, and the
    next save would be built on it."""


def size_of(content: str) -> int:
    """How many bytes a version row says this text is: its UTF-8."""
    return len(content) if content.isascii() else len(content.encode())


def digest_of(content: str) -> str:
    """The key `SharedText` keeps this text under: SHA-256 of its UTF-8, in hex."""
    return hashlib.sha256(content.encode()).hexdigest()


async def store_shared_text(session: AsyncSession, content: str) -> str:
    """Store `content` once, and return the digest a version row names it by.

    `ON CONFLICT DO NOTHING`, so a text already stored costs one index probe
    and no row. Two transactions storing the same new text at once are safe:
    the second waits for the first, and then finds it there.
    """
    digest = digest_of(content)
    await session.exec(
        insert(SharedText)
        .values(digest=digest, content=content, size=len(content.encode()))
        .on_conflict_do_nothing(index_elements=["digest"])
    )
    return digest


async def store_shared_texts(session: AsyncSession, contents: Iterable[str]) -> dict[str, str]:
    """`store_shared_text` for many at once: each text's digest, by the text.

    Asks which are stored already and sends only the others, so a class given
    the same files sends their text once and not once a student. A row is
    never deleted, so one found is there for good."""
    digests = {content: digest_of(content) for content in contents}
    if not digests:
        return digests
    found = await session.exec(
        select(SharedText.digest).where(col(SharedText.digest).in_(sorted(set(digests.values()))))
    )
    stored = set(found.all())
    new_rows = [
        {"digest": digest, "content": content, "size": len(content.encode())}
        # In one order, so that two of these storing the same new texts at once
        # wait for each other and never both at once.
        for content, digest in sorted(digests.items(), key=lambda item: item[1])
        if digest not in stored
    ]
    if new_rows:
        await session.exec(
            insert(SharedText).values(new_rows).on_conflict_do_nothing(index_elements=["digest"])
        )
    return digests


def unseed(delta: Delta, seed_text: str | None) -> Delta:
    """A stored delta as the chain reads it.

    A row with a seed was a create stored as a reference to `seed_text`, its
    shared text; it reads as the insert of that text. Any other row reads as
    the delta it holds.
    """
    return delta if seed_text is None else [{"insert": seed_text}]


@dataclass(frozen=True)
class _Anchor:
    text: str
    position: int


_THE_BEGINNING = _Anchor(text="", position=BEFORE_ANY_WRITE)


@dataclass(frozen=True)
class _Write:
    """One text write, as the chain reads it."""

    position: int
    size: int
    delta: Delta


@final
class _ReconstructionCache:
    """Reconstructed text, kept under the write it belongs to.

    Sound with no invalidation step at all, which is the whole reason to key
    it this way: `(entry, position)` names a COMMITTED write, and what a write
    left never changes afterwards. A line here is either absent or right. It
    is never stale.
    """

    def __init__(self, *, budget: int) -> None:
        self._budget = budget
        self._texts: OrderedDict[tuple[UUID, int], str] = OrderedDict()
        self._positions: dict[UUID, set[int]] = {}
        self._characters = 0

    def get(self, entry: UUID, position: int) -> str | None:
        text = self._texts.get((entry, position))
        if text is not None:
            self._texts.move_to_end((entry, position))
        return text

    def nearest(self, entry: UUID, position: int) -> _Anchor | None:
        """The version of this entry in hand that is fewest writes away.

        Over one entry's positions rather than the whole cache: an entry has
        as many of these as it has versions, and the cache has as many as the
        deployment has files.
        """
        positions = self._positions.get(entry)
        if not positions:
            return None
        closest = min(positions, key=lambda at: abs(at - position))
        text = self.get(entry, closest)
        return None if text is None else _Anchor(text=text, position=closest)

    def put(self, entry: UUID, position: int, text: str) -> None:
        if len(text) > self._budget:
            return  # a line that would evict everything else keeps nothing
        self._forget(entry, position)
        self._texts[(entry, position)] = text
        self._positions.setdefault(entry, set()).add(position)
        self._characters += len(text)
        while self._characters > self._budget:
            (oldest_entry, at), _ = next(iter(self._texts.items()))
            self._forget(oldest_entry, at)

    def forget(self, entry: UUID) -> None:
        for position in tuple(self._positions.get(entry, ())):
            self._forget(entry, position)

    def _forget(self, entry: UUID, position: int) -> None:
        text = self._texts.pop((entry, position), None)
        if text is None:
            return
        self._characters -= len(text)
        positions = self._positions.get(entry)
        if positions is not None:
            positions.discard(position)
            if not positions:
                del self._positions[entry]


@final
class Text:
    def __init__(self, *, remember: int = REMEMBERED_CHARACTERS) -> None:
        self._reconstructions = _ReconstructionCache(budget=remember)
        self._damaged: set[UUID] = set()
        """Entries whose chain was found not to fit, by this process."""

    async def _anchor(self, session: AsyncSession, entry_id: UUID) -> _Anchor:
        """The cached text and the write it is as of; the empty text before
        any write when there is no cache row, as for a file not written since
        it was created, or when the row doesn't measure what that write was."""
        row = (
            await session.exec(
                select(
                    col(TextContentCache.content),
                    col(TextContent.position),
                    col(TextContent.size),
                )
                .join(
                    TextContent,
                    col(TextContent.id) == col(TextContentCache.content_id),
                )
                .where(col(TextContentCache.entry_id) == entry_id)
            )
        ).first()
        if row is None:
            return _THE_BEGINNING
        content, position, size = row
        if size_of(content) != size:
            _log.error("entry %s: its cached text is not the %s bytes that were written", entry_id, size)
            return _THE_BEGINNING
        return _Anchor(text=content, position=position)

    async def _read_writes(
        self, session: AsyncSession, entry_id: UUID, *, after: int, through: int
    ) -> list[_Write]:
        """Every text write this entry gained in (after, through], oldest
        first, and before them the one standing at `after`, if there is one:
        it says what the text there measures.

        Binary writes in that span contribute nothing: an entry's text chain
        runs through its text writes alone, so a file that went text -> binary
        -> text still reconstructs.
        """
        standing = (
            select(func.max(col(TextContent.position)))
            .where(col(TextContent.entry_id) == entry_id, col(TextContent.position) <= after)
            .scalar_subquery()
        )
        rows = (
            select(
                col(TextContent.position),
                col(TextContent.size),
                col(TextContent.delta),
                col(SharedText.content),
            )
            .outerjoin(SharedText, col(SharedText.digest) == col(TextContent.seed))
            .where(
                col(TextContent.entry_id) == entry_id,
                col(TextContent.position) >= func.coalesce(standing, BEFORE_ANY_WRITE),
                col(TextContent.position) <= through,
            )
            .order_by(col(TextContent.position))
        )
        return [
            _Write(position=position, size=size, delta=unseed(delta, seed_text))
            for position, size, delta, seed_text in await session.exec(rows)
        ]

    async def at(self, session: AsyncSession, entry_id: UUID, position: int) -> str:
        """The entry's text as of `position` -- empty if it held none by then.

        Reads the session it is given and remembers nothing, because a writer
        calls this mid-transaction: `remember` has flushed rows that only this
        session can see, and what they say is not yet true for anybody else.
        Reads of committed writes want `read_committed` instead.
        """
        return await self._read(
            session, entry_id, position, await self._anchor(session, entry_id)
        )

    async def read_committed(
        self, session: AsyncSession, entry_id: UUID, position: int
    ) -> str:
        """The text a COMMITTED write left, remembered between calls.

        The same answer `at` gives, by the same route. What it adds is that
        the result is kept, and that the next read of a nearby version folds
        from the nearest one already in hand instead of walking back from the
        newest -- which is the difference between one delta per version and
        the whole chain per version when a client replays a backlog.

        ONLY FOR WRITES THAT HAVE LANDED. Called with a session in the middle
        of a transaction it would remember rows nobody else can see yet.
        """
        cached_text = self._reconstructions.get(entry_id, position)
        if cached_text is not None:
            return cached_text
        if entry_id in self._damaged:  # nothing in hand may be walked on from
            return await self._read_from_both_ends(session, entry_id, position)

        origin = self._reconstructions.nearest(entry_id, position)
        if (
            origin is None
            or abs(origin.position - position) > WALK_WITHOUT_CHECKING_THE_ANCHOR
        ):
            anchor = await self._anchor(session, entry_id)
            self._reconstructions.put(entry_id, anchor.position, anchor.text)
            if origin is None or abs(anchor.position - position) < abs(
                origin.position - position
            ):
                origin = anchor

        text = await self._read(session, entry_id, position, origin)
        self._reconstructions.put(entry_id, position, text)
        return text

    async def _read(
        self, session: AsyncSession, entry_id: UUID, position: int, origin: _Anchor
    ) -> str:
        """`_walk_to` from `origin`, or from both ends where the chain is
        damaged."""
        if entry_id not in self._damaged:
            try:
                return await self._walk_to(session, entry_id, position, origin)
            except DamagedText as damage:
                _log.error("%s", damage)
                self._damaged.add(entry_id)
                self._reconstructions.forget(entry_id)
        return await self._read_from_both_ends(session, entry_id, position)

    async def _read_from_both_ends(
        self, session: AsyncSession, entry_id: UUID, position: int
    ) -> str:
        """The text at `position` of a chain known to be damaged.

        A delta that was moved still fits in one direction: an insertion put
        elsewhere is noticed only going back, a deletion only going forward,
        and what lies beyond is as long as it should be, and wrong. But one end
        or the other reaches every version without passing the damage. So a
        version that only one end reaches is right, and so is one they agree
        on; where they differ, nobody can say which is.
        """
        newest = await self._anchor(session, entry_id)
        if position == newest.position:
            return newest.text  # stored as it is, not folded
        readings: set[str] = set()
        for end in {_THE_BEGINNING, newest}:
            try:
                readings.add(await self._walk_to(session, entry_id, position, end))
            except DamagedText:
                continue
        if len(readings) != 1:
            raise DamagedText(f"entry {entry_id}: position {position} is on the far side of damage from either end")
        return readings.pop()

    def keep_committed(self, entry_id: UUID, position: int, text: str) -> None:
        """What `read_committed` would find that this write left, from whoever
        committed it: a starter file's text is in hand as it is given, and
        read by everybody who opens it. The files of a class then share the
        one string.

        AFTER THE COMMIT, and never before it: a write rolled back would be
        remembered as one that landed."""
        self._reconstructions.put(entry_id, position, text)

    async def _walk_to(
        self, session: AsyncSession, entry_id: UUID, position: int, origin: _Anchor
    ) -> str:
        """`origin`, walked to `position` -- forwards or backwards as needed.

        Correct from ANY version of this entry, not only from the anchor: the
        deltas in a span are a fact about the span, so folding them onto the
        text at one end reaches the other regardless of where the newest write
        happens to be. `DamagedText` when they don't fit there, or lead to a
        text that isn't as long as the one that was written.
        """
        if position == origin.position:
            return origin.text  # the span is empty: nothing to read
        forwards = position > origin.position
        after, through = sorted((origin.position, position))
        writes = await self._read_writes(session, entry_id, after=after, through=through)
        standing = [write for write in writes if write.position <= after]
        reached = writes if forwards else standing
        size = reached[-1].size if reached else 0
        try:
            text = await self._fold(
                apply_deltas if forwards else recover_base,
                origin.text,
                [write.delta for write in writes if write.position > after],
            )
        except (ValueError, KeyError, TypeError):
            # Without the misfit itself, which quotes what somebody wrote.
            raise DamagedText(
                f"entry {entry_id}: position {position} can't be read from {origin.position}: a delta doesn't fit"
            ) from None
        if size_of(text) != size:
            raise DamagedText(
                f"entry {entry_id}: position {position} read from {origin.position} is {size_of(text)} bytes, not {size}"
            )
        return text

    @staticmethod
    async def _fold(
        fold: Callable[[str, Iterable[Delta]], str], base: str, deltas: list[Delta]
    ) -> str:
        """Off the event loop when it is big enough to be worth the handoff."""
        if not deltas:
            return base
        if len(base) * len(deltas) < FOLD_IN_A_THREAD_ABOVE:
            return fold(base, deltas)
        return await asyncio.to_thread(fold, base, deltas)

    async def remember(
        self, session: AsyncSession, row: TextContent, content: str
    ) -> None:
        """Re-anchor the chain at `row`, which must be the entry's newest.

        WRITES ONLY. A create leaves no cache row: its chain is one delta from
        the empty text, and a cache row would store a starter file's text once
        more for every workspace given it. The first write makes the row.

        One statement, executed before returning, never left to a flush: a
        later write in the same unit of work reads the anchor back with a
        SELECT to fold its delta against. That SELECT reads columns rather
        than a mapped object, so nothing in the session can hold a stale copy
        of this row.

        Nothing is told to `_reconstructions` here. This runs inside the write's
        transaction, which may still be rolled back, and a write that lands
        invalidates nothing that is already held: the versions in hand are
        older ones, and what they say stays true.
        """
        await session.flush()  # the write this anchors must exist first
        await session.exec(
            insert(TextContentCache)
            .values(id=uuid4(), entry_id=row.entry_id, content_id=row.id, content=content)
            .on_conflict_do_update(
                index_elements=["entry_id"],
                set_={"content_id": row.id, "content": content},
            )
        )
