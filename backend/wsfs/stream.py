"""The event stream, which is the logs themselves.

One applied transaction takes exactly one workspace position, and which log
its rows landed in IS which event it was. Nothing publishes events; there is
no second write to fail independently of the first, and nothing to derive by
comparing a row against its predecessor.
"""

from __future__ import annotations

from base64 import b64encode
from itertools import chain, groupby
from operator import attrgetter
from typing import TypeVar, final
from uuid import UUID

from sqlalchemy import bindparam, func, union_all, update
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Event, Kind, Metadata, Location, StreamEvent
from .models import (
    LOGS,
    ContentRow,
    Deletion,
    Entry,
    Name,
    Parent,
    TextContent,
    TransactionRow,
    WorkspaceHead,
)
from .tree import HoldingWrite, Node, occurrence_of


MOST_UPDATE = 64 * 1024
"""The longest update, in bytes, that everybody in a workspace is sent with a
write. Few of them have the file open; those ask for a longer one."""

NOTHING = b"\x00\x00"
"""The Yjs update with nothing in it."""


@final
class CommittedEvent:
    """An event and the stream position it was committed at.

    The position never reaches a client -- it exists so a stream can splice
    its replay onto its live feed without sending anything twice.
    """

    __slots__ = ("position", "event")

    def __init__(self, position: int, event: StreamEvent) -> None:
        self.position = position
        self.event = event


# Built once: every write runs both, and putting a statement together costs
# this process as much as running it costs Postgres.
_LOCK = (
    select(col(WorkspaceHead.position))
    .where(col(WorkspaceHead.workspace_id) == bindparam("workspace"))
    .with_for_update(key_share=True)  # FOR NO KEY UPDATE
)
_TAKE_NEXT = (
    update(WorkspaceHead)
    .where(col(WorkspaceHead.workspace_id) == bindparam("workspace"))
    .values(position=col(WorkspaceHead.position) + 1)
    .returning(col(WorkspaceHead.position))
    .execution_options(synchronize_session=False)  # no row of it is held as an object
)
_TAKE_RUN = (
    update(WorkspaceHead)
    .where(col(WorkspaceHead.workspace_id) == bindparam("workspace"))
    .values(position=col(WorkspaceHead.position) + bindparam("count"))
    .returning(col(WorkspaceHead.position))
    .execution_options(synchronize_session=False)
)


@final
class Positions:
    """A workspace's stream positions, issued by the database.

    `lock` takes the workspace's `WorkspaceHead` row FOR NO KEY UPDATE, as the
    first thing a unit of work that may change the workspace does, and holds
    it until that unit of work commits or rolls back. Every read its judgment
    makes therefore comes after the previous writer's commit, from whichever
    process that writer ran in, and `take` hands out the next number from the
    same row. A unit of work that rolls back rolls its positions back with it,
    so positions are dense and a number nobody holds is never handed out
    twice.

    The in-process controller (`controller.py`) still queues one workspace's
    writes inside a process, so the row is rarely contended; it is what makes
    a second process, a deploy's overlap or a script safe rather than
    corrupting.
    """

    def __init__(self, session: AsyncSession, workspace_id: UUID, last: int) -> None:
        self._session = session
        self._workspace_id = workspace_id
        self._last = last

    @classmethod
    async def lock(
        cls, session: AsyncSession, workspace_id: UUID, stream: "Stream"
    ) -> "Positions":
        """Lock the workspace for this transaction, and say where it stands.

        A workspace with no row yet gets one, seeded from its logs (`high_water`,
        zero for a new workspace), so a database that predates the table, or a
        row deleted by hand, costs one slow lock rather than reissued positions.
        """
        named = {"workspace": workspace_id}
        last = (await session.execute(_LOCK, named)).scalar_one_or_none()
        if last is None:
            seed = await stream.high_water(session, workspace_id)
            await session.exec(
                insert(WorkspaceHead)
                .values(workspace_id=workspace_id, position=seed)
                .on_conflict_do_nothing(index_elements=["workspace_id"])
            )
            last = (await session.execute(_LOCK, named)).scalar_one()
        return cls(session, workspace_id, last)

    @staticmethod
    async def begin(session: AsyncSession, workspace_id: UUID) -> None:
        """Give a workspace the row `lock` takes, in the transaction that makes
        the workspace. Nothing has happened in it, so it starts at zero, and
        its first lock need not look through its logs to find that out."""
        await session.exec(insert(WorkspaceHead).values(workspace_id=workspace_id, position=0))

    @property
    def at(self) -> int:
        """The last position taken, committed or taken in this transaction."""
        return self._last

    async def take(self) -> int:
        result = await self._session.execute(_TAKE_NEXT, {"workspace": self._workspace_id})
        position = result.scalar_one()
        # The row is locked by this transaction, so nothing else moved it.
        assert position == self._last + 1, (position, self._last)
        self._last = position
        return position

    async def take_run(self, count: int) -> range:
        """The next `count` positions, in one statement: what `count` calls of
        `take` would have answered."""
        result = await self._session.execute(
            _TAKE_RUN, {"workspace": self._workspace_id, "count": count}
        )
        first, position = self._last + 1, result.scalar_one()
        assert position == self._last + count, (position, self._last, count)
        self._last = position
        return range(first, position + 1)


@final
class Stream:
    async def _changes(
        self,
        session: AsyncSession,
        log: type[TransactionRow],
        workspace_id: UUID,
        after: int,
        through: int | None,
    ) -> list[TransactionRow]:
        query = (
            select(log)
            .join(Entry, col(Entry.id) == col(log.entry_id))
            .where(col(Entry.workspace_id) == workspace_id, col(log.position) > after)
        )
        if through is not None:
            query = query.where(col(log.position) <= through)
        return list(await session.exec(query))

    def _value(
        self, event: Event, rows: list[TransactionRow], entry: Entry
    ) -> Metadata | Location | str | UUID | bool | None:
        """What a transaction says about the entry it names."""
        if event is Event.CREATE:
            return self._born(rows, entry)
        if event is Event.MOVE:
            return Location(
                name=_one(rows, Name).name,
                parent=_one(rows, Parent).parent_entry_id,
            )
        if event is Event.NAME:
            return _one(rows, Name).name
        if event is Event.PARENT:
            return _one(rows, Parent).parent_entry_id
        if event is Event.DELETE:
            return _one(rows, Deletion).deleted
        # A write says nothing here: cached content and its kind are stale, and
        # the next Content fetch reveals the rest. Those who have the file open
        # get what changed in its document (`_change_in`).
        return None

    def _born(self, rows: list[TransactionRow], entry: Entry) -> Metadata:
        """A create writes the entry's name, parent and deletion logs at once
        (and its content, for a file), which is exactly what makes it
        recognizable: no other transaction does."""
        name_row = _one(rows, Name)
        parentage = _one(rows, Parent)
        deletion = _one(rows, Deletion)
        content = _first(rows, ContentRow)
        return Node(
            entry=entry,
            name=name_row.name,
            name_version=name_row.id,
            name_position=name_row.position,
            parent=parentage.parent_entry_id,
            parent_version=parentage.id,
            deleted=deletion.deleted,
            deleted_version=deletion.id,
            content=None
            if content is None
            else HoldingWrite(
                content.id,
                content.position,
                self._kind(content),
                occurrence_of(content),
            ),
            # A birth is ONE transaction, so every row here shares an
            # occurrence and there is nothing to pick between.
            modified_at=occurrence_of(name_row),
        ).metadata

    def _kind(self, content: ContentRow) -> Kind:
        return Kind.TEXT if isinstance(content, TextContent) else Kind.BINARY

    async def emit(
        self, session: AsyncSession, rows: list[TransactionRow]
    ) -> CommittedEvent:
        """The event one transaction's rows are.

        Public because the choke point has these rows in its hand the moment
        it writes them: reading them back out of five logs to say what just
        happened would be asking the database to tell us what we told it.
        """
        entry = await session.get(Entry, rows[0].entry_id)
        assert entry is not None
        return self._announce(rows, entry)

    def _announce(self, rows: list[TransactionRow], entry: Entry) -> CommittedEvent:
        first_row = rows[0]
        event = find_event(rows)
        update, document = _change_in(rows) if event is Event.WRITE else (None, None)
        return CommittedEvent(
            position=first_row.position,
            event=StreamEvent(
                type=event,
                id=first_row.entry_id,
                transaction=first_row.id,
                value=self._value(event, rows, entry),
                update=update,
                document=document,
                user=first_row.user_id,
                at=occurrence_of(first_row),
            ),
        )

    async def _between(
        self, session: AsyncSession, workspace_id: UUID, after: int, through: int | None
    ) -> list[CommittedEvent]:
        all_rows = sorted(
            chain.from_iterable(
                [
                    await self._changes(session, log, workspace_id, after, through)
                    for log in LOGS
                ]
            ),
            key=lambda row: (row.position, row.id),
        )
        if not all_rows:
            return []
        # Read together, not by `emit` one event at a time: somebody back after
        # an afternoon away missed hundreds.
        entries = {
            entry.id: entry
            for entry in await session.exec(
                select(Entry).where(col(Entry.id).in_({row.entry_id for row in all_rows}))
            )
        }
        # Grouped by the transaction that wrote them, which is what actually
        # makes rows one event. Position only orders the result -- so two
        # writers that somehow collided on one would produce an ugly stream,
        # never a wrong one.
        return [
            self._announce(rows, entries[rows[0].entry_id])
            for rows in (list(group) for _, group in groupby(all_rows, key=attrgetter("id")))
        ]

    async def since(
        self, session: AsyncSession, workspace_id: UUID, position: int
    ) -> list[CommittedEvent]:
        """Everything after `position`, as ONE observation of the five logs.

        Repeatable read, and not for tidiness. A transaction's rows are spread
        across up to four logs, and read committed hands every statement its
        own snapshot -- so a transaction committing between two of these five
        queries is seen in some logs and not in others. A folder create caught
        that way arrives as {parent, deletion}, which is not an event at all;
        caught the other way it arrives as a bare `name`, which IS one, for an
        entry the client has never heard of. The first kills the stream loudly
        and the second loses the entry in silence, which is worse.

        The rows were one transaction when they were written, and this is what
        makes them one transaction when they are read. It has to be the first
        statement in its transaction: postgres fixes the snapshot at the first
        read and will not change the level afterwards.
        """
        _ = await session.connection(
            execution_options={"isolation_level": "REPEATABLE READ"}
        )
        return await self._between(session, workspace_id, after=position, through=None)

    async def at(self, session: AsyncSession, workspace_id: UUID, position: int) -> list[CommittedEvent]:
        """What was committed at this one position. For a unit of work that has
        the workspace locked, so that nothing is seen half written."""
        return await self._between(session, workspace_id, after=position - 1, through=position)

    async def high_water(self, session: AsyncSession, workspace_id: UUID) -> int:
        """The last position this workspace used, read out of the logs.

        Used only to make a `WorkspaceHead` row that is missing. After that the
        row is the counter: it is written in the same database transaction as
        the rows it numbers.
        """
        newest = union_all(
            *(
                select(func.max(col(log.position)).label("position"))
                .join(Entry, col(Entry.id) == col(log.entry_id))
                .where(col(Entry.workspace_id) == workspace_id)
                for log in LOGS
            )
        ).subquery()
        return (await session.exec(select(func.max(newest.c.position)))).one() or 0


def _change_in(rows: list[TransactionRow]) -> tuple[str | None, UUID | None]:
    """`StreamEvent.update` and `StreamEvent.document`. A write that changed
    nothing brings an update with nothing in it."""
    [row] = rows
    if not isinstance(row, TextContent) or len(row.update or b"") > MOST_UPDATE:
        return None, None
    return b64encode(row.update or NOTHING).decode(), row.document


SHAPES = (Name, Parent, Deletion, ContentRow)

ANNOUNCES: dict[frozenset[type[TransactionRow]], Event] = {
    frozenset({Name, Parent, Deletion}): Event.CREATE,
    frozenset({Name, Parent, Deletion, ContentRow}): Event.CREATE,
    frozenset({Name, Parent}): Event.MOVE,
    frozenset({Name}): Event.NAME,
    frozenset({Parent}): Event.PARENT,
    frozenset({Deletion}): Event.DELETE,
    frozenset({ContentRow}): Event.WRITE,
}


def find_event(rows: list[TransactionRow]) -> Event:
    """Which logs a transaction wrote IS which event it was.

    A create writes the three that place an entry (and the content a file is
    born with); a move writes the two that say where it lives; everything else
    writes exactly one.
    """
    shapes = frozenset(
        shape for shape in SHAPES if any(isinstance(row, shape) for row in rows)
    )
    if shapes not in ANNOUNCES:
        # Unreachable: every operation writes one of these combinations, and
        # `since` reads all five logs at one snapshot so a transaction cannot
        # be seen half-written. Named anyway, because the bare KeyError this
        # replaces said only that a frozenset was missing.
        raise AssertionError(
            f"no event writes {sorted(shape.__name__ for shape in shapes)} "
            f"(transaction {rows[0].id})"
        )
    return ANNOUNCES[shapes]


Row = TypeVar("Row", bound=TransactionRow)


def _one(rows: list[TransactionRow], kind: type[Row]) -> Row:
    """The row a transaction wrote to one particular log -- there is exactly
    one."""
    (match,) = (row for row in rows if isinstance(row, kind))
    return match


def _first(rows: list[TransactionRow], kind: type[Row]) -> Row | None:
    """A folder is born without content, so this one may be missing."""
    return next((row for row in rows if isinstance(row, kind)), None)
