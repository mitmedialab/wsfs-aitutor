"""What the tree currently denotes.

An entry's name, parent, deletion and content each live in their own log, and
the newest row of each is what the entry currently is. `models.Head` holds
exactly that, one row per entry, kept by the choke point in the same
transaction as the logs -- so the current tree is a read of those rows.

Every query here reads the tables in `models`, imported like any other. `Tree`
holds nothing of its own; it is a class because `service.Workspaces` carries
one beside the stream and the text.
"""

from __future__ import annotations

from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, cast, final
from uuid import UUID

from sqlalchemy import ColumnElement, func, true
from sqlalchemy.orm import Mapped
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Kind, Metadata, Occurrence
from .minted import minted_at
from .models import (
    BlobContent,
    Deletion,
    Entry,
    FileDocument,
    Head,
    Name,
    Parent,
    TextContent,
    TransactionRow,
    Type,
)

BEFORE_ANY_POSITION = 0


def build_occurrence(transaction: UUID, offset: int | None, accepted_at: datetime) -> Occurrence:
    """Both clocks that saw one transaction, from the three things a row holds.

    Taken apart rather than taking a row, because content reaches this through
    a union of two logs and arrives as columns rather than as an object.
    """
    return Occurrence(minted_at=minted_at(transaction), offset=offset, accepted_at=accepted_at)


def occurrence_of(row: TransactionRow) -> Occurrence:
    return build_occurrence(row.id, row.utc_offset, row.timestamp)


def _position(row: Any) -> int:
    return row.position


Lookup = Callable[[UUID], Awaitable["Node | None"]]
"""How a walk asks for one entry -- so a caller can answer from what it knows."""


@final
@dataclass(frozen=True)
class HoldingWrite:
    """Which write currently holds an entry's content, and where it landed."""

    version: UUID
    position: int
    kind: Kind
    at: Occurrence


@final
@dataclass(frozen=True)
class Node:
    """One entry as of the newest row in each of its logs."""

    entry: Entry
    name: str
    name_version: UUID
    name_position: int
    parent: UUID | None
    parent_version: UUID
    deleted: bool
    deleted_version: UUID
    content: HoldingWrite | None
    modified_at: Occurrence
    """Whichever of the four rows above landed last -- the entry's mtime."""
    document: UUID | None = None
    """The file's Yjs document (`models.FileDocument.name`), as things stand
    now. None of the past (`Tree.nodes_at`)."""

    @property
    def id(self) -> UUID:
        return self.entry.id

    @property
    def is_folder(self) -> bool:
        return self.entry.type is Type.FOLDER

    @property
    def content_version(self) -> UUID | None:
        return None if self.content is None else self.content.version

    @property
    def content_position(self) -> int:
        return BEFORE_ANY_POSITION if self.content is None else self.content.position

    @property
    def metadata(self) -> Metadata:
        return Metadata(
            id=self.entry.id,
            type=self.entry.type,
            name=self.name,
            parent=self.parent,
            deleted=self.deleted or None,
            name_version=self.name_version,
            parent_version=self.parent_version,
            deleted_version=self.deleted_version,
            content_version=self.content_version,
            document=self.document,
            modified_at=self.modified_at,
        )


def node_of(entry: Entry, head: Head, document: UUID | None) -> Node:
    content = (
        None
        if head.content_version is None
        else HoldingWrite(
            head.content_version,
            cast(int, head.content_position),
            Kind(head.content_kind),
            build_occurrence(
                head.content_version,
                head.content_offset,
                cast(datetime, head.content_accepted_at),
            ),
        )
    )
    return Node(
        entry=entry,
        name=head.name,
        name_version=head.name_version,
        name_position=head.name_position,
        parent=head.parent_entry_id,
        parent_version=head.parent_version,
        deleted=head.deleted,
        deleted_version=head.deleted_version,
        content=content,
        modified_at=build_occurrence(
            head.modified_version, head.modified_offset, head.modified_accepted_at
        ),
        document=document,
    )


Segments = tuple[str, ...]
"""One path, taken apart. The tuple is the key everything here is indexed by:
a path is only ever compared to another path segment by segment, and comparing
the strings would make `a/b` and `a//b` two different files."""


def held_paths(nodes: list[Node]) -> dict[Segments, Node]:
    """Every live entry's path, walked DOWN from the root.

    Down rather than up, and that is what makes reachability free: an entry
    under a tombstoned folder is never reached, so it never gets a path, so
    nothing here can find it or write to it -- which is right, because a
    caller naming `attic/notes.md` means the folder it can see, not the one
    somebody deleted last week. Creating a fresh `attic` is the correct answer
    and the one that falls out.

    Names are unique among LIVE siblings -- the controller settles collisions
    -- so a path names at most one entry and this map cannot lose one.
    """
    live = {node.id: node for node in nodes if not node.deleted}
    below: dict[UUID | None, list[Node]] = {}
    for node in live.values():
        if node.parent is None or node.parent in live:
            below.setdefault(node.parent, []).append(node)

    paths: dict[Segments, Node] = {}
    queue: deque[tuple[Segments, Node]] = deque(
        ((node.name,), node) for node in below.get(None, [])
    )
    while queue:
        at, node = queue.popleft()
        paths[at] = node
        for child in below.get(node.id, []):
            queue.append((at + (child.name,), child))
    return paths


@final
class Tree:
    """Reads of the current tree, off `models.Head`: one row per entry,
    maintained by the choke point in the same transaction as the logs. And of
    the tree as it was at a position (`nodes_at`), off the logs themselves."""

    def _current(self, workspace_id: UUID, entry_id: UUID | None = None):
        statement = (
            select(Entry, Head, FileDocument.name)
            .join(Head, col(Head.entry_id) == col(Entry.id))
            .join(FileDocument, col(FileDocument.entry_id) == col(Entry.id), isouter=True)
            .where(col(Head.workspace_id) == workspace_id)
        )
        if entry_id is not None:
            statement = statement.where(col(Head.entry_id) == entry_id)
        # Heads change, unlike log rows: a session that read one earlier must
        # get what the row says now, not the object it already holds.
        return statement.execution_options(populate_existing=True)

    # -- reading it ------------------------------------------------------------

    async def node(
        self, session: AsyncSession, workspace_id: UUID, entry_id: UUID
    ) -> Node | None:
        row = (await session.exec(self._current(workspace_id, entry_id))).first()
        return None if row is None else node_of(*row)

    async def nodes(self, session: AsyncSession, workspace_id: UUID) -> list[Node]:
        """Every entry INCLUDING tombstones -- reconciliation depends on them,
        so tombstones must outlive the longest offline session a client has."""
        return [node_of(*row) for row in await session.exec(self._current(workspace_id))]

    async def nodes_at(
        self, session: AsyncSession, workspace_id: UUID, position: int
    ) -> list[Node]:
        """`nodes`, as they were once the change at `position` had landed.

        The newest row of each log no later than `position`, each an index
        seek (`build_log_constraints`), so the cost is the number of entries
        and not the length of their histories. Entries made later have no
        such row, and are left out."""
        names = await self._newest(session, workspace_id, position, Name, col(Name.name))
        parents = await self._newest(session, workspace_id, position, Parent, col(Parent.parent_entry_id))
        deletions = await self._newest(session, workspace_id, position, Deletion, col(Deletion.deleted))
        texts = await self._newest(session, workspace_id, position, TextContent)
        blobs = await self._newest(session, workspace_id, position, BlobContent)
        entries = await session.exec(select(Entry).where(col(Entry.workspace_id) == workspace_id))

        nodes: list[Node] = []
        for entry in entries:
            if entry.id not in names:
                continue  # made later
            name, parent, deletion = names[entry.id], parents[entry.id], deletions[entry.id]
            text, blob = texts.get(entry.id), blobs.get(entry.id)
            content = max((one for one in (text, blob) if one is not None), key=_position, default=None)
            changed = [one for one in (name, parent, deletion, content) if one is not None]
            nodes.append(
                Node(
                    entry=entry,
                    name=name.name,
                    name_version=name.id,
                    name_position=name.position,
                    parent=parent.parent_entry_id,
                    parent_version=parent.id,
                    deleted=deletion.deleted,
                    deleted_version=deletion.id,
                    content=(
                        None
                        if content is None
                        else HoldingWrite(
                            content.id,
                            content.position,
                            Kind.TEXT if content is text else Kind.BINARY,
                            occurrence_of(content),
                        )
                    ),
                    modified_at=occurrence_of(max(changed, key=_position)),
                )
            )
        return nodes

    async def _newest(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        position: int,
        log: type[TransactionRow],
        *values: Mapped[Any],
    ) -> dict[UUID, Any]:
        """Each entry's newest row in `log` no later than `position`: who and
        when it was, and `values`. Never a whole row, which for text is a
        delta nobody here reads."""
        newest = (
            select(col(log.id), col(log.position), col(log.timestamp), col(log.utc_offset), *values)  # pyright: ignore[reportCallIssue, reportArgumentType]
            .where(col(log.entry_id) == col(Entry.id), col(log.position) <= position)
            .order_by(col(log.position).desc())
            .limit(1)
            .lateral()
        )
        rows = await session.exec(
            select(col(Entry.id).label("entry_id"), *newest.c)  # pyright: ignore[reportCallIssue, reportArgumentType]
            .join(newest, true())
            .where(col(Entry.workspace_id) == workspace_id)
        )
        return {row.entry_id: row for row in rows}

    def _live_children(self, workspace_id: UUID, holder: UUID | None):
        return select(col(Head.entry_id)).where(
            col(Head.workspace_id) == workspace_id,
            _under(holder),
            col(Head.deleted) == False,  # noqa: E712
        )

    async def is_name_taken(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        *,
        parent: UUID | None,
        name: str,
        excluded_id: UUID | None,
    ) -> bool:
        """Uniqueness among LIVE siblings, case-sensitively.

        Case-sensitive because the tree is read by a Linux-shaped runtime
        where `Foo.py` and `foo.py` are two importable modules. Changing this
        later means reconciling workspaces that already hold colliding pairs.

        Judged here, against the heads, by the one writer that holds the
        workspace's lock (`stream.Positions.lock`).
        """
        conflicts = self._live_children(workspace_id, parent).where(
            col(Head.name) == name, self._other_than(excluded_id)
        )
        return (await session.exec(conflicts.limit(1))).first() is not None

    async def at_root(
        self, session: AsyncSession, workspace_id: UUID, name: str
    ) -> Node | None:
        """The live entry called `name` at the workspace's root, if there is
        one. At most one: names are unique among live siblings."""
        entry_id = (
            await session.exec(
                self._live_children(workspace_id, None).where(col(Head.name) == name).limit(1)
            )
        ).first()
        return None if entry_id is None else await self.node(session, workspace_id, entry_id)

    async def is_claimed_first(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        *,
        parent: UUID | None,
        name: str,
        before: int,
        excluded_id: UUID,
    ) -> bool:
        """Whether a live sibling took this name earlier than `before`.

        First claim wins, so two entries that arrive holding one name are
        settled in the order they arrived rather than the order they are
        looked at.
        """
        earlier = self._live_children(workspace_id, parent).where(
            col(Head.name) == name,
            col(Head.name_position) < before,
            col(Head.entry_id) != excluded_id,
        )
        return (await session.exec(earlier.limit(1))).first() is not None

    async def children(
        self, session: AsyncSession, workspace_id: UUID, parent: UUID | None
    ) -> int:
        siblings = self._live_children(workspace_id, parent)
        return (
            await session.exec(select(func.count()).select_from(siblings.subquery()))
        ).one()

    def _other_than(self, entry_id: UUID | None) -> ColumnElement[bool]:
        return true() if entry_id is None else col(Head.entry_id) != entry_id

    # -- walking it -------------------------------------------------------------

    async def ancestors(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        entry_id: UUID,
        *,
        look_up: Lookup | None = None,
    ) -> AsyncIterator[Step]:
        """From the entry's parent up to the workspace root.

        Yields what it FOUND at each rung, not just the id it followed: the
        walk had to fetch the node to keep climbing, and every caller wants
        it. Handing back ids alone made `lineage` fetch each one a second
        time, which doubled the cost of the walk for nothing.

        `look_up` is how a caller that already knows some of these entries
        supplies them. A unit of work walking a thousand creates into one
        folder climbs the same rungs a thousand times, and the walk is the
        expensive part of judging a placement -- but only the caller knows
        whether its knowledge is still good, so the default is to ask the
        database every time.
        """
        find = look_up or (lambda at: self.node(session, workspace_id, at))
        rungs: set[UUID] = set()
        at = await find(entry_id)
        while at is not None and at.parent is not None and at.parent not in rungs:
            parent_id = at.parent
            rungs.add(parent_id)
            at = await find(parent_id)
            yield Step(id=parent_id, node=at)

    async def lineage(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        entry_id: UUID,
        *,
        look_up: Lookup | None = None,
    ) -> Lineage:
        """Deleting a folder tombstones the folder, not its contents. What the
        subtree loses is reachability, and that is what nothing may be added to."""
        ancestor_ids: list[UUID] = []
        interrupted = False
        async for step in self.ancestors(
            session, workspace_id, entry_id, look_up=look_up
        ):
            ancestor_ids.append(step.id)
            interrupted = interrupted or step.node is None or step.node.deleted
        return Lineage(ancestors=tuple(ancestor_ids), interrupted=interrupted)

    async def descends_from(
        self,
        session: AsyncSession,
        workspace_id: UUID,
        entry_id: UUID,
        ancestor_id: UUID,
        *,
        look_up: Lookup | None = None,
    ) -> bool:
        return entry_id == ancestor_id or (
            await self.lineage(session, workspace_id, entry_id, look_up=look_up)
        ).under(ancestor_id)


@final
@dataclass(frozen=True)
class Step:
    """One rung of a walk up the tree: the parent an entry pointed at, and
    what is actually there -- which is `None` when it points at nothing, a
    routine possibility now that clients mint their own ids."""

    id: UUID
    node: "Node | None"


def _under(holder: UUID | None) -> ColumnElement[bool]:
    at = col(Head.parent_entry_id)
    return at.is_(None) if holder is None else at == holder


@final
@dataclass(frozen=True)
class Lineage:
    """One walk from an entry up to the workspace root, answering everything
    the walk can answer: how deep it sits, what encloses it, and whether
    anything on the way up has been deleted."""

    ancestors: tuple[UUID, ...]
    interrupted: bool

    @property
    def depth(self) -> int:
        return len(self.ancestors)

    def under(self, ancestor_id: UUID) -> bool:
        return ancestor_id in self.ancestors
