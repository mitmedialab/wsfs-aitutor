"""Adjudication, and the one path every applied mutation takes.

The two halves are kept apart on purpose.

`refusal()` is judgment, and it is pure: it reads the workspace and answers
why a request cannot be applied, or None. A refusal is kept in tables of its
own (`decline`), which dedup, the stream and a file's history never read --
presenting the same transaction again re-runs this function and produces the
same answer, computed against the workspace as it stands rather than as it
once stood.

`approve()` is the choke point. It and, for a workspace's first files,
`create_first()` are the only things that write what was applied: they take
the next workspace position, stamp it onto the rows, and append them -- all
in the caller's single database transaction. The rows ARE the event log, so
there is nothing that could drift from them.

Dedup therefore only has to protect what was applied: finding a transaction id
in the logs means the change already happened, and the recorded answer is
served instead of a second application. Which logs hold it says WHICH change,
so an id reused for a different operation is refused rather than acknowledged
into silence.

Every CAS token is per-property. A write does not invalidate a concurrent
rename, because the rename presents the name's token and the write moved the
content's -- the two are independent by construction.
"""

from __future__ import annotations

import asyncio
import logging
import re
from base64 import b64decode
from dataclasses import dataclass, field, replace
from itertools import count, islice
from collections.abc import Awaitable, Callable, Collection, Iterator, Sequence
from typing import Any, cast, final
from datetime import datetime
from uuid import UUID

from sqlalchemy import bindparam, literal, union_all
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from . import documents, heads, minted, records, refusals, stream
from .blobs import Blobs
from .contract import (
    Acknowledgment,
    BinaryBody,
    Body,
    Create,
    Delete,
    Kind,
    Metadata,
    Execute,
    Move,
    Operation,
    Refusal,
    Rejection,
    Rename,
    Reparent,
    Response,
    Save,
    SeenVersions,
    SubmittedRequest,
    TextBody,
    TransactionRequest,
    Snapshot,
    Undelete,
    Write,
)
from .diff import diff_to_delta
from .documents import line_feeds
from .host import Errands, PlacedEdit, name_room
from .merge import Change, Edit, join_nearest, merge
from .models import (
    CONTENT,
    LOGS,
    REFUSED_CONTENT,
    REFUSED_LOGS,
    BlobContent,
    ContentRow,
    Deletion,
    Entry,
    Name,
    Origin,
    Parent,
    RefusedText,
    TextContent,
    TransactionRow,
    Type,
)
from .text import DamagedText, Text, size_of, store_shared_text, store_shared_texts
from .tree import Lineage, Node, Tree

_log = logging.getLogger(__name__)

MOST_NESTING = 64
MOST_SIBLINGS = 10_000
MOST_NUMBERED_CANDIDATES = 98
"""How far `notes (2).md`, `notes (3).md`... is followed before a settling
create takes an entry-id suffix instead. Every candidate is one query, and
past a hundred collisions on one name the tidy answer has stopped being
worth what it costs to find."""
LONGEST_NAME_IN_BYTES = 255
UNNAMEABLE = re.compile(r"[/\\\x00-\x1f\x7f]")


@dataclass
class Outcome:
    """What the client is told, and what the workspace's streams are told."""

    response: Response
    events: list[stream.CommittedEvent] = field(default_factory=list)
    is_replay: bool = False
    """It was applied before, and nothing is applied now. Whether anybody heard
    of it then isn't known (`main._tell_again`)."""


class Deferrals:
    """Entries created during this unit of work, whose names settle at the end.

    A create that collides on name is resolved by renaming it. The ordinary
    reason a create collides at all is a client that made an entry and then
    typed a real name over it -- so settling at the end of the unit of work
    rather than at the create itself lets that rename land first, and the
    collision usually turns out never to have mattered.
    """

    def __init__(self) -> None:
        self._new_entries: list[UUID] = []

    def note(self, entry_id: UUID) -> None:
        self._new_entries.append(entry_id)

    def __iter__(self):
        return iter(self._new_entries)


@final
@dataclass(frozen=True)
class Workspaces:
    """The queries that read the file system's tables.

    Built once per backend and carried from there. Only `text` holds anything
    -- the texts already reconstructed -- which is why this is an object to
    share rather than a set of functions to call.
    """

    tree: Tree = field(default_factory=Tree)
    stream: stream.Stream = field(default_factory=stream.Stream)
    text: Text = field(default_factory=Text)


@dataclass
class Told:
    """What the documents' host is to hear of a unit of work once it is
    committed (`Submission.commit`)."""

    pulls: set[str] = field(default_factory=set)
    """Rooms with something waiting that the host may not have."""
    closed: set[str] = field(default_factory=set)
    """Rooms whose document is over."""


@dataclass(frozen=True)
class Submission:
    """One request being adjudicated against one workspace."""

    schema: Workspaces
    session: AsyncSession
    workspace: UUID
    user: UUID
    blobs: Blobs
    positions: stream.Positions
    deferrals: Deferrals = field(default_factory=Deferrals)
    writable: bool = True
    """Whether the host lets `user` change this workspace. False refuses
    every change with `Refusal.READ_ONLY` and still records snapshots, runs
    and drafts. True for everything in-process (`place`, `clone`): those
    callers decided whose behalf they act on themselves."""

    pinned_names: frozenset[str] = frozenset()
    """Names at the root that may not be deleted, renamed or moved: the files
    the app acts on (`watch.Watcher.list_pinned`). Refused `Refusal.PINNED`."""

    stored_blobs: frozenset[str] = frozenset()
    """Digests already found in the blob store, before the workspace was
    locked (`main.open_submission`). Bytes are never deleted, so these need
    not be asked about again; anything else is asked about when judged."""

    errands: Errands = field(kw_only=True)
    """What the host is told, which `commit` does."""

    origin: Origin | None = None
    """Where everything written here comes from, when the server is the
    writer (`Origin.TUTOR`, `Origin.PROGRAM`). None for a person's requests,
    each of which says its own (`origin_of`)."""
    told: Told = field(default_factory=Told)

    looked_up: dict[UUID, Node | None] = field(default_factory=dict)
    """Entries this submission has already read, and the ones it found absent.

    A unit of work reads the same entries over and over: every create walks its
    whole lineage to the root, and a thousand queued creates into one folder
    walk the same twenty ancestors a thousand times. Nothing else can write
    this workspace while the submission holds its controller, so the only thing
    that can make a remembered entry wrong is this submission itself -- and
    whatever it applies forgets the entries it stamped. Absence is remembered
    on the same terms: a folder that does not exist yet is created here or not
    at all.
    """

    @property
    def text(self) -> Text:
        return self.schema.text

    @property
    def stream(self) -> "stream.Stream":
        return self.schema.stream

    def origin_of(self, request: TransactionRequest) -> Origin:
        """Where the content this request brings comes from. The server's own
        word first. A person's create is a write of the whole file."""
        if self.origin is not None:
            return self.origin
        if isinstance(request, Save):
            return request.origin or Origin.TYPING
        return (request.origin if isinstance(request, Write) else None) or Origin.WRITE

    async def commit(self) -> None:
        """Commit everything done here, and only then tell the host of it."""
        await self.session.commit()
        for room in self.told.closed:
            self.errands.close(room)
        for room in self.told.pulls:
            self.errands.pull(room)

    async def node(self, entry_id: UUID) -> Node | None:
        if entry_id not in self.looked_up:
            self.looked_up[entry_id] = await self.schema.tree.node(
                self.session, self.workspace, entry_id
            )
        return self.looked_up[entry_id]

    def forget(self, entry_id: UUID) -> None:
        """Forget an entry, because this submission just moved it."""
        _ = self.looked_up.pop(entry_id, None)

    async def lineage(self, entry_id: UUID) -> Lineage:
        return await self.schema.tree.lineage(
            self.session, self.workspace, entry_id, look_up=self.node
        )

    async def is_claimed_first(self, node: Node) -> bool:
        return await self.schema.tree.is_claimed_first(
            self.session,
            self.workspace,
            parent=node.parent,
            name=node.name,
            before=node.name_position,
            excluded_id=node.id,
        )

    async def is_name_taken(
        self, *, parent: UUID | None, name: str, excluded_id: UUID | None
    ) -> bool:
        return await self.schema.tree.is_name_taken(
            self.session, self.workspace, parent=parent, name=name, excluded_id=excluded_id
        )

    async def children(self, parent: UUID | None) -> int:
        return await self.schema.tree.children(self.session, self.workspace, parent)

    async def descends_from(self, entry_id: UUID, ancestor_id: UUID) -> bool:
        return await self.schema.tree.descends_from(
            self.session, self.workspace, entry_id, ancestor_id, look_up=self.node
        )


# -- tokens ---------------------------------------------------------------------


async def _was_issued(
    submission: Submission,
    node: Node,
    token: UUID | None,
    among: tuple[type[TransactionRow], ...],
) -> bool:
    """A token is real if a transaction on THIS entry minted it.

    `None` is real too: it is what an entry with no content has always
    presented. A token belonging to another entry is not -- accepting it would
    let one entry's history vouch for another's.
    """
    if token is None:
        return True
    for table in among:
        row = await submission.session.get(table, token)
        if row is not None and row.entry_id == node.id:
            return True
    return among == CONTENT and await _was_kept_beside(submission, node, token)


async def _was_kept_beside(submission: Submission, node: Node, version: UUID) -> bool:
    """Whether this is a save or a draft of this file that didn't become what
    it says. Its author goes on from there, and is behind, not mistaken."""
    for table in REFUSED_CONTENT:
        kept = select(table.id).where(col(table.transaction) == version, col(table.entry_id) == node.id)
        if (await submission.session.exec(kept.limit(1))).first() is not None:
            return True
    return False


async def _cas(
    submission: Submission,
    node: Node,
    presented_version: UUID | None,
    *,
    current: UUID | None,
    among: tuple[type[TransactionRow], ...],
    stale: str,
) -> str | None:
    """Compare-and-swap on one property.

    A token that is not current either lost a race or was never issued at all,
    and a client's answer to those differs entirely: rebase and retry, or
    discard local state and re-Initialize.
    """
    if presented_version == current:
        return None
    if not await _was_issued(submission, node, presented_version, among):
        return Refusal.UNKNOWN_VERSION
    return stale




# -- judgment: why a request cannot be applied, if it cannot --------------------


def refuses_name(name: str) -> str | None:
    """Why this cannot be what an entry is called, or None.

    PUBLIC because a path segment and an entry name are the same thing, and
    `place` splits paths into them. Two definitions of what a name may be
    would be two definitions that eventually disagree.
    """
    if not name or name in (".", ".."):
        return Refusal.NAME_INVALID
    if UNNAMEABLE.search(name) or name != name.strip():
        return Refusal.NAME_INVALID
    if len(name.encode()) > LONGEST_NAME_IN_BYTES:
        return Refusal.NAME_INVALID
    return None


@final
@dataclass(frozen=True)
class FolderRefusals:
    """The three ways a folder can fail to take an entry, in the words the
    site asking uses for it. A create is going to a `parent`; a move is going
    to a `destination`; the fault is the same either way and the client needs
    to hear which of its own words it applies to."""

    unknown_folder: str
    not_a_folder: str
    deleted_folder: str


AS_PARENT = FolderRefusals(
    unknown_folder=Refusal.PARENT_UNKNOWN,
    not_a_folder=Refusal.PARENT_NOT_A_FOLDER,
    deleted_folder=Refusal.PARENT_DELETED,
)

AS_DESTINATION = FolderRefusals(
    unknown_folder=Refusal.DESTINATION_UNKNOWN,
    not_a_folder=Refusal.DESTINATION_NOT_A_FOLDER,
    deleted_folder=Refusal.DESTINATION_DELETED,
)


@final
@dataclass(frozen=True)
class Destination:
    """Where an entry is being put, walked once.

    Judging a placement asks the same walk three questions -- is the folder
    there, is it still reachable, how deep does that put the child -- and the
    walk is the expensive part. It happens here, and the answers are read off
    this.
    """

    parent: UUID | None
    holder: Node | None
    """`None` at the workspace root, and also when the id names nothing."""
    lineage: Lineage | None

    @property
    def child_depth(self) -> int:
        """How deep an entry placed here would sit."""
        return 0 if self.lineage is None else self.lineage.depth + 1


async def _destination(submission: Submission, parent: UUID | None) -> Destination:
    if parent is None:
        return Destination(parent=None, holder=None, lineage=None)
    holder = await submission.node(parent)
    return Destination(
        parent=parent,
        holder=holder,
        lineage=None if holder is None else await submission.lineage(holder.id),
    )


def _find_folder_refusal(where: Destination, reasons: FolderRefusals) -> str | None:
    """A folder that cannot take an entry, and why.

    "Never existed" and "was deleted" are kept apart deliberately. Under
    server-minted ids a parent that does not exist was impossible; a client
    that mints its own can name one that was never created -- which is
    precisely what happens to every nested create queued behind a refused
    one -- and telling that client its folder "was deleted" is a lie about
    something it never made.
    """
    if where.parent is None:
        return None  # the root takes everything
    if where.holder is None:
        return reasons.unknown_folder
    if not where.holder.is_folder:
        return reasons.not_a_folder
    assert where.lineage is not None
    if where.holder.deleted or where.lineage.interrupted:
        return reasons.deleted_folder
    return None


async def _overfull(submission: Submission, where: Destination) -> str | None:
    """A client that mints its own ids can mint unbounded ones offline, so the
    shape of the tree is bounded here rather than by how much a client sends.

    Only the place itself is looked at: a folder moved may hold folders that
    end up deeper than `MOST_NESTING`."""
    if where.child_depth >= MOST_NESTING:
        return Refusal.TOO_DEEP
    if await submission.children(where.parent) >= MOST_SIBLINGS:
        return Refusal.FOLDER_FULL
    return None


async def _refuses_create(submission: Submission, request: Create) -> str | None:
    # A name collision is NOT refused here: a create has no prior version to
    # CAS against, so refusing it would be the only thing standing between two
    # offline clients and a lost `notes.md`. `_available_name` settles it.
    if (unnameable := refuses_name(request.name)) is not None:
        return unnameable
    if await _bytes_are_missing(submission, request.content):
        return Refusal.BYTES_NEVER_STORED
    where = await _destination(submission, request.parent)
    if (folder_refusal := _find_folder_refusal(where, AS_PARENT)) is not None:
        return folder_refusal
    return await _overfull(submission, where)


async def _bytes_are_missing(submission: Submission, body: Body | None) -> bool:
    if not isinstance(body, BinaryBody) or body.hash in submission.stored_blobs:
        return False
    return not await submission.blobs.holds(body.hash)


def _find_pinned_refusal(submission: Submission, node: Node) -> str | None:
    """A file the app acts on stays where it is, under its name."""
    if node.parent is None and node.name in submission.pinned_names:
        return Refusal.PINNED
    return None


async def _refuses_delete(submission: Submission, request: Delete) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        return None  # already what was asked for; nothing to refuse
    if (pinned_refusal := _find_pinned_refusal(submission, node)) is not None:
        return pinned_refusal
    if (unissued_reason := await _any_unissued(submission, node, request.seen_versions)) is not None:
        return unissued_reason
    if _still_as_seen(node, request.seen_versions):
        return None
    return _what_later_versions_touched(node, request.seen_versions)


async def _find_place_to_return_to(submission: Submission, node: Node) -> Destination:
    """The folder it was in, or the top level when that folder is gone too."""
    where = await _destination(submission, node.parent)
    if _find_folder_refusal(where, AS_PARENT) is None:
        return where
    return await _destination(submission, None)


async def _refuses_undelete(submission: Submission, request: Undelete) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if not node.deleted:
        return None  # already what was asked for; nothing to refuse
    return await _overfull(submission, await _find_place_to_return_to(submission, node))


def _pair_presented_versions(
    seen_versions: SeenVersions,
) -> tuple[tuple[UUID | None, tuple[type[TransactionRow], ...]], ...]:
    return (
        (seen_versions.name_version, (Name,)),
        (seen_versions.parent_version, (Parent,)),
        (seen_versions.deleted_version, (Deletion,)),
        (seen_versions.content_version, CONTENT),
    )


async def _any_unissued(submission: Submission, node: Node, seen_versions: SeenVersions) -> str | None:
    for token, among in _pair_presented_versions(seen_versions):
        if not await _was_issued(submission, node, token, among):
            return Refusal.UNKNOWN_VERSION
    return None


def _still_as_seen(node: Node, seen_versions: SeenVersions) -> bool:
    return (
        seen_versions.name_version,
        seen_versions.parent_version,
        seen_versions.deleted_version,
        seen_versions.content_version,
    ) == (
        node.name_version,
        node.parent_version,
        node.deleted_version,
        node.content_version,
    )


def _what_later_versions_touched(node: Node, seen_versions: SeenVersions) -> str:
    """Delete's refusal names what the client would have destroyed unseen.

    A move counts as a change of name: both change where the entry lives in
    the namespace, and the contract's reasons have no third word.
    """
    name = (seen_versions.name_version, seen_versions.parent_version) != (node.name_version, node.parent_version)
    content = seen_versions.content_version != node.content_version
    if not name and not content:
        return Refusal.DELETED_AND_BACK
    return Refusal.describe_modification(name=name, content=content)


async def _refuses_rename(submission: Submission, request: Rename) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        return Refusal.ENTRY_DELETED
    if (pinned_refusal := _find_pinned_refusal(submission, node)) is not None:
        return pinned_refusal
    if (unnameable := refuses_name(request.name)) is not None:
        return unnameable
    if (
        conflict := await _cas(
            submission,
            node,
            request.name_version,
            current=node.name_version,
            among=(Name,),
            stale=Refusal.ALREADY_RENAMED,
        )
    ) is not None:
        return conflict
    if await submission.is_name_taken(
        parent=node.parent, name=request.name, excluded_id=node.id
    ):
        return Refusal.NAME_TAKEN
    return None


async def _refuses_reparent(submission: Submission, request: Reparent) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        return Refusal.ENTRY_DELETED
    if (pinned_refusal := _find_pinned_refusal(submission, node)) is not None:
        return pinned_refusal
    if (
        conflict := await _cas(
            submission,
            node,
            request.parent_version,
            current=node.parent_version,
            among=(Parent,),
            stale=Refusal.ALREADY_MOVED,
        )
    ) is not None:
        return conflict
    return await _refuses_destination(submission, node, request.parent, node.name)


async def _would_detach_the_subtree(
    submission: Submission, moving_node: Node, destination: UUID | None
) -> bool:
    """Moving a folder inside itself severs it from the root, unreachably."""
    return destination is not None and await submission.descends_from(
        destination, moving_node.id
    )


async def _refuses_move(submission: Submission, request: Move) -> str | None:
    """A move is a rename and a reparent judged together, so that neither can
    land without the other."""
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        return Refusal.ENTRY_DELETED
    if (pinned_refusal := _find_pinned_refusal(submission, node)) is not None:
        return pinned_refusal
    if (unnameable := refuses_name(request.name)) is not None:
        return unnameable
    if (stale := await _cas(
        submission, node, request.name_version,
        current=node.name_version, among=(Name,),
        stale=Refusal.ALREADY_RENAMED,
    )) is not None:
        return stale
    if (stale := await _cas(
        submission, node, request.parent_version,
        current=node.parent_version, among=(Parent,),
        stale=Refusal.ALREADY_MOVED,
    )) is not None:
        return stale
    return await _refuses_destination(submission, node, request.parent, request.name)


async def _refuses_destination(
    submission: Submission, node: Node, parent: UUID | None, name: str
) -> str | None:
    """Everything about where an entry is going, in the order a reader would
    ask it: does it exist, would it swallow itself, is there room, is the name
    free."""
    where = await _destination(submission, parent)
    if (folder_refusal := _find_folder_refusal(where, AS_DESTINATION)) is not None:
        return folder_refusal
    if await _would_detach_the_subtree(submission, node, parent):
        return Refusal.DESTINATION_INSIDE_ENTRY
    if (full := await _overfull(submission, where)) is not None:
        return full
    if await submission.is_name_taken(parent=parent, name=name, excluded_id=node.id):
        return Refusal.NAME_TAKEN
    return None


async def _refuses_write(submission: Submission, request: Write) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        # The bytes are not lost with the transaction: the client parks them.
        return Refusal.ENTRY_DELETED
    if node.is_folder:
        return Refusal.NOT_A_FILE
    if (
        conflict := await _cas(
            submission,
            node,
            request.content_version,
            current=node.content_version,
            among=CONTENT,
            stale=Refusal.ALREADY_WRITTEN,
        )
    ) is not None:
        return conflict
    if await _bytes_are_missing(submission, request.content):
        return Refusal.BYTES_NEVER_STORED
    return None


async def _refuses_save(submission: Submission, request: Save) -> str | None:
    node = await submission.node(request.id)
    if node is None:
        return Refusal.ENTRY_UNKNOWN
    if node.deleted:
        return Refusal.ENTRY_DELETED
    if node.is_folder:
        return Refusal.NOT_A_FILE
    if node.content is None or node.content.kind is not Kind.TEXT:
        return Refusal.NOT_TEXT
    return None


_JUDGMENT: dict[Operation, Callable[[Submission, Any], Awaitable[str | None]]] = {
    Operation.CREATE: _refuses_create,
    Operation.DELETE: _refuses_delete,
    Operation.UNDELETE: _refuses_undelete,
    Operation.RENAME: _refuses_rename,
    Operation.REPARENT: _refuses_reparent,
    Operation.MOVE: _refuses_move,
    Operation.WRITE: _refuses_write,
    Operation.SAVE: _refuses_save,
}


async def refusal(submission: Submission, request: SubmittedRequest) -> str | None:
    """Why this request cannot be applied to this workspace, if it cannot.

    Reads only. `decline` is what keeps a record.
    """
    return await _JUDGMENT[request.op](submission, request)


_TOKEN_AT_STAKE: dict[Operation, Callable[[Node], UUID | None]] = {
    Operation.RENAME: lambda node: node.name_version,
    Operation.REPARENT: lambda node: node.parent_version,
    Operation.WRITE: lambda node: node.content_version,
    Operation.SAVE: lambda node: node.content_version,
}


async def _conflicting_version(
    submission: Submission, request: SubmittedRequest
) -> UUID | None:
    """What a client rebases onto: the current token of the property it lost.

    A delete gets none -- it presented four tokens, so what it needs back is a
    fresh look at the entry, not one value.
    """
    at_stake = _TOKEN_AT_STAKE.get(request.op)
    node = None if at_stake is None else await submission.node(request.id)
    return None if node is None or at_stake is None else at_stake(node)


# -- the choke point ---------------------------------------------------------------


AppliedRows = tuple[TransactionRow, ...]


async def approve(submission: Submission, *rows: TransactionRow) -> AppliedRows:
    """Take the next position, stamp it onto the rows, append them, and move
    the entry's head to what they say.

    The position is issued by the database, from the workspace's row that
    this unit of work locked before it read anything (`stream.Positions`).
    The head (`models.Head`) is written in the same transaction, so the
    current tree can never disagree with the logs.

    Rows sharing a position are one transaction, and only a create or a move
    writes more than one.

    The stamped rows come back rather than the number, because the rows ARE
    the event: announcing what just happened by re-reading five logs at that
    position would be asking the database to repeat what we just told it.
    """
    position = await submission.positions.take()
    for row in rows:
        row.position = position
        submission.forget(row.entry_id)
    submission.session.add_all(rows)
    await submission.session.flush()
    await heads.advance(submission.session, submission.workspace, rows)
    return rows


async def _acknowledge(submission: Submission, rows: AppliedRows) -> Outcome:
    return Outcome(Acknowledgment(), await _announce(submission, rows))


async def _announce(
    submission: Submission, *transactions: AppliedRows | None
) -> list[stream.CommittedEvent]:
    return [
        await submission.stream.emit(submission.session, list(rows))
        for rows in transactions
        if rows
    ]


def _by(user: UUID, request: TransactionRequest) -> dict[str, Any]:
    """A transaction's own id is the primary key of every row it applies.

    Which also carries when the client acted: the id is a UUIDv7, so the
    millisecond it was minted rides along in the key. What the key cannot hold
    is which clock the client was reading, so the offset is stamped beside it.
    The server's own clock arrives by default, from `WithTime`.
    """
    return {
        "id": request.transaction,
        "user_id": user,
        "utc_offset": request.offset,
    }


# -- application: what an accepted request appends ------------------------------------


def _number_name(name: str, suffix: object) -> str:
    stem, dot, extension = name.rpartition(".")
    if not stem:  # a dotfile has no extension to protect
        return f"{name} ({suffix})"
    return f"{stem} ({suffix}){dot}{extension}"


def _candidates(name: str) -> Iterator[str]:
    """`notes (2).md`, `notes (3).md`, and so on."""
    for index in islice(count(2), MOST_NUMBERED_CANDIDATES):
        yield _number_name(name, index)


async def _available_name(submission: Submission, node: Node) -> str:
    """A free name near the one asked for -- and a certainly-free one if the
    neighborhood is that crowded. Each candidate costs a query, so the
    numbered run is bounded and the fallback ends it in one step rather than
    counting on towards `MOST_SIBLINGS`."""
    for candidate in _candidates(node.name):
        if not await submission.is_name_taken(
            parent=node.parent, name=candidate, excluded_id=node.id
        ):
            return candidate
    return _number_name(node.name, node.id.hex)


async def _identify(submission: Submission, request: Create) -> Entry:
    """The entry has to exist before the logs that point at it do, and nothing
    else in this transaction reads it into being."""
    entry = Entry(
        id=request.id, workspace_id=submission.workspace, type=request.type
    )
    submission.session.add(entry)
    submission.forget(entry.id)  # anything that read it read its absence
    await submission.session.flush()
    return entry


async def _apply_create(submission: Submission, request: Create) -> Outcome:
    entry = await _identify(submission, request)
    stamp = _by(submission.user, request)
    # One minted id names every row, so a client can predict all four of its
    # own tokens. They diverge on first mutation.
    # A file is born with content and a folder with none, so a create is the
    # only transaction that writes a fourth log.
    new_rows: list[TransactionRow] = [
        Name(entry_id=entry.id, name=request.name, **stamp),
        Parent(entry_id=entry.id, parent_entry_id=request.parent, **stamp),
        Deletion(entry_id=entry.id, deleted=False, **stamp),
    ]
    content = await _content_row(
        submission, entry.id, request, request.content, base=""
    )
    if content is not None:
        new_rows.append(content)
    stamped_rows = await approve(submission, *new_rows)
    # No `_anchor_text`: a create's chain is one delta from the empty text,
    # and anchoring it would store its text again. See `Text.remember`.
    submission.deferrals.note(entry.id)
    return await _acknowledge(submission, stamped_rows)


async def create_first(
    submission: Submission, requests: Sequence[Create]
) -> list[stream.CommittedEvent] | None:
    """Apply these creates to a workspace nothing has ever happened in, as one
    batch; or None, with nothing written, when one of them needs judging.

    A class opens an activity within a minute, and each student's work is
    given the same starter files. Adjudicated one at a time a file costs a
    dozen statements, most of them questions whose answer is known in an empty
    workspace: no id of theirs was used, no name is taken, no folder is full.

    THE ROWS ARE THE ONES `adjudicate` WOULD LEAVE, request by request: the
    same logs, positions, heads, shared texts and events
    (`test_first_files_are_stored_as_the_same_files_created_one_by_one_are`).
    For ids minted by the caller, a folder before what is in it, and never for
    a client's requests: a client's may be a replay, which only `adjudicate`
    recognizes. `None` for anything it might refuse or rename, so that
    `adjudicate` stays the one place that says why.
    """
    if not requests or not submission.writable or submission.positions.at != 0:
        return None
    if not await _are_plainly_creatable(submission, requests):
        return None
    session = submission.session
    entries = [
        Entry(id=request.id, workspace_id=submission.workspace, type=request.type)
        for request in requests
    ]
    session.add_all(entries)
    await session.flush()  # the rows below name them, and each other's
    digests = await store_shared_texts(
        session,
        [
            request.content.content
            for request in requests
            if isinstance(request.content, TextBody) and request.content.content
        ],
    )
    creates: list[AppliedRows] = []
    for request, position in zip(requests, await submission.positions.take_run(len(requests))):
        stamp = _by(submission.user, request)
        rows: list[TransactionRow] = [
            Name(entry_id=request.id, name=request.name, **stamp),
            Parent(entry_id=request.id, parent_entry_id=request.parent, **stamp),
            Deletion(entry_id=request.id, deleted=False, **stamp),
        ]
        body = request.content
        if isinstance(body, TextBody) and body.content:
            content = TextContent(
                entry_id=request.id,
                size=len(body.content.encode()),
                mime="text/plain",
                delta=[],
                seed=digests[body.content],
                origin=submission.origin_of(request),
                **stamp,
            )
        else:
            content = await _content_row(submission, request.id, request, body, base="")
        if content is not None:
            rows.append(content)
        for row in rows:
            row.position = position
        submission.forget(request.id)
        creates.append(tuple(rows))
    session.add_all(row for rows in creates for row in rows)
    await session.flush()
    await heads.begin(session, submission.workspace, creates)
    return await _announce(submission, *creates)


async def _are_plainly_creatable(submission: Submission, requests: Sequence[Create]) -> bool:
    """Whether every one of these would be created under the name it asks for,
    in a workspace with nothing in it: `_refuses_create`, and the name
    collisions `settle` looks for, asked of the requests themselves."""
    depths: dict[UUID | None, int] = {None: 0}
    names: dict[UUID | None, set[str]] = {}
    for request in requests:
        siblings = names.setdefault(request.parent, set())
        if (
            request.parent not in depths
            or depths[request.parent] >= MOST_NESTING
            or len(siblings) >= MOST_SIBLINGS
            or request.name in siblings
            or refuses_name(request.name) is not None
            or await _bytes_are_missing(submission, request.content)
        ):
            return False
        siblings.add(request.name)
        if request.type is Type.FOLDER:
            depths[request.id] = depths[request.parent] + 1
    return True


async def _anchor_text(
    submission: Submission, row: ContentRow | None, body: Body | None
) -> None:
    if isinstance(row, TextContent) and isinstance(body, TextBody):
        await submission.text.remember(submission.session, row, body.content)


async def settle(submission: Submission) -> list[stream.CommittedEvent]:
    """Rename anything created here that is still sharing a sibling's name.

    Runs once, at the end of the unit of work, after every queued transaction
    has had its say. Rather than quietly substituting a name nobody asked for,
    the create was applied as asked and is renamed now -- so a client learns
    the settled name through the ordinary `name` event, and nothing about the
    create response is special.
    """
    return await _announce(
        submission,
        *[await _settle_name(submission, entry) for entry in submission.deferrals],
    )


async def _settle_name(submission: Submission, entry_id: UUID) -> AppliedRows | None:
    node = await submission.node(entry_id)
    if node is None or node.deleted:
        return None  # a tombstone holds no name to collide with
    if not await submission.is_claimed_first(node):
        return None
    return await approve(submission, await _issue_from_controller(submission, node))


async def _issue_from_controller(submission: Submission, node: Node) -> Name:
    """A transaction no client minted (`_place_again` makes the other kind).
    Its id is the controller's, and it reaches every client as an ordinary name
    event. Attributed to whoever is presenting the work, because their work is
    what needed settling.

    A v7 like everyone else's, so this transaction answers "when did it happen"
    out of its id the way every other one does. No offset: the only clock that
    saw this is this process's, and that is what `WithTime` already records --
    claiming a client's zone for work no client asked for would be a fiction.
    """
    return Name(
        id=minted.mint(),
        entry_id=node.id,
        user_id=submission.user,
        name=await _available_name(submission, node),
    )


async def _apply_delete(submission: Submission, request: Delete) -> Outcome:
    node = await _live(submission, request)
    if node.deleted:
        # Acknowledging beats inventing a refusal for work already done.
        return Outcome(Acknowledgment())
    stamp = _by(submission.user, request)
    return await _acknowledge(
        submission,
        await approve(
            submission,
            Deletion(entry_id=node.id, deleted=True, **stamp),
        ),
    )


async def _apply_undelete(submission: Submission, request: Undelete) -> Outcome:
    node = await _live(submission, request)
    if not node.deleted:
        return Outcome(Acknowledgment())
    # Placed first, so that nobody is ever shown two entries at one path.
    placed_rows = await _place_again(submission, node)
    stamp = _by(submission.user, request)
    back_rows = await approve(
        submission, Deletion(entry_id=node.id, deleted=False, **stamp)
    )
    if (name := await documents.find_name(submission.session, node.id)) is not None:
        # What was typed while it was deleted: nothing of that is a version yet,
        # and the host makes one of it once it has stored it again. It owes
        # that from now on, whether or not it hears of it here.
        await documents.owe(submission.session, node.id)
        submission.told.pulls.add(name_room(node.id, name))
    return Outcome(
        Acknowledgment(), await _announce(submission, placed_rows, back_rows)
    )


async def _place_again(submission: Submission, node: Node) -> AppliedRows | None:
    """Move an entry about to be brought back out of the way of what is there
    now. The controller's transaction, like a settled name: see
    `_issue_from_controller`."""
    where = await _find_place_to_return_to(submission, node)
    is_moving = where.parent != node.parent
    is_taken = await submission.is_name_taken(
        parent=where.parent, name=node.name, excluded_id=node.id
    )
    if not is_moving and not is_taken:
        return None
    node = replace(node, parent=where.parent)
    stamp: dict[str, Any] = {"id": minted.mint(), "entry_id": node.id, "user_id": submission.user}
    name = await _available_name(submission, node) if is_taken else node.name
    placement: list[TransactionRow] = [Name(name=name, **stamp)]
    if is_moving:
        placement.append(Parent(parent_entry_id=node.parent, **stamp))
    return await approve(submission, *placement)


async def _apply_rename(submission: Submission, request: Rename) -> Outcome:
    node = await _live(submission, request)
    stamp = _by(submission.user, request)
    return await _acknowledge(
        submission,
        await approve(
            submission,
            Name(entry_id=node.id, name=request.name, **stamp),
        ),
    )


async def _apply_reparent(submission: Submission, request: Reparent) -> Outcome:
    node = await _live(submission, request)
    stamp = _by(submission.user, request)
    return await _acknowledge(
        submission,
        await approve(
            submission,
            Parent(
                entry_id=node.id, parent_entry_id=request.parent, **stamp
            ),
        ),
    )


async def _apply_move(submission: Submission, request: Move) -> Outcome:
    node = await _live(submission, request)
    stamp = _by(submission.user, request)
    return await _acknowledge(
        submission,
        await approve(
            submission,
            Name(entry_id=node.id, name=request.name, **stamp),
            Parent(entry_id=node.id, parent_entry_id=request.parent, **stamp),
        ),
    )


async def _apply_write(submission: Submission, request: Write) -> Outcome:
    """The writer's text becomes a version, as they sent it, and nobody else is
    asked: the documents' host may be away.

    Of a file with a document, the change they made is to be made in that too.
    It waits for the host as the two versions it lies between
    (`documents.wait_for_merge`), and the host is told to come. That row is
    what the host is asked for until it has made the change
    (`documents.list_waiting`), so nothing is said to be owed besides. Until
    then, nobody's save becomes what the file says (`_apply_save`). Bytes end
    the document, and what waited for it."""
    node, body = await _live(submission, request), request.content
    session = submission.session
    name = await documents.find_name(session, node.id)
    try:
        standing = await submission.text.at(session, node.id, node.content_position)
    except DamagedText:
        return await decline(submission, request, Refusal.UNREADABLE)
    row = await _content_row(submission, node.id, request, body, base=standing)
    assert row is not None
    if name is not None:
        room = name_room(node.id, name)
        if isinstance(body, TextBody):
            assert node.content_version is not None, "a file with a document holds text"
            await documents.wait_for_merge(
                session, node.id, name, base=node.content_version, after=row.id, user=submission.user
            )
            submission.told.pulls.add(room)
        else:
            _ = await documents.end(session, node.id)
            submission.told.closed.add(room)
    rows = await approve(submission, row)
    await _anchor_text(submission, row, body)
    return await _acknowledge(submission, rows)


MOST_EDITS = 10_000
"""How many edits the documents' host is asked to make for one write. See
`merge.join_nearest`."""


async def place_change(live: str, before: str, after: str) -> list[PlacedEdit]:
    """What a writer who made `after` of `before` changes in a document that
    says `live` now, with what people typed in it since. The document has line
    feeds, whatever the writer's lines end with."""
    live, change = line_feeds(live), Change(before=line_feeds(before), after=line_feeds(after))
    edits = join_nearest(live, await asyncio.to_thread(merge, live, change), MOST_EDITS)
    return _place_in_utf16(live, edits)


def _place_in_utf16(text: str, edits: Sequence[Edit]) -> list[PlacedEdit]:
    """`edits`, which are in order, counted as Yjs counts."""
    placed: list[PlacedEdit] = []
    at = units = 0
    for edit in edits:
        units += _count_utf16(text[at : edit.at])
        placed.append(
            PlacedEdit(at=units, remove=_count_utf16(text[edit.at : edit.at + edit.remove]), insert=edit.insert)
        )
        at = edit.at
    return placed


def _count_utf16(text: str) -> int:
    return len(text) if text.isascii() else len(text.encode("utf-16-le")) // 2


async def _append_text(submission: Submission, row: ContentRow, text: str) -> AppliedRows:
    """Append `row`, a version at which the file says `text`."""
    assert isinstance(row, TextContent)
    rows = await approve(submission, row)
    await submission.text.remember(submission.session, row, text)
    return rows


async def _apply_save(submission: Submission, request: Save) -> Outcome:
    """The author's text is stored as it is, whatever anybody else typed. It is
    what the file says from now on if they had seen all of what it says so far.
    Otherwise it is kept beside the file (`_keep_beside`).

    THEY HAD SEEN ALL OF IT TOO WHEN THEIR TEXT IS THE FILE'S, to the letter,
    though the save names an older version. Somebody who types alone and stops
    is overtaken by the host, which makes a version of what they typed before
    their own save of it arrives. That version has no author. Theirs comes
    after it, says the same, and is theirs: a version is what one person saw
    at one moment, and this is what they saw.

    KEPT BESIDE TOO WHILE A WRITE WAITS for the host to make it of the document
    (`documents.wait_for_merge`), whatever version the save names: its author's
    page may have heard of the write and not have its words, and would put the
    old text back. A program writes `settings.json` while an admin has it open;
    the admin's page saves a moment later. What they typed is handed in as
    always, and is in the file once the host has merged.

    A version even when nothing in it was new, as when a second tab saved the
    same: snapshots and later writes may name it."""
    node, session = await _live(submission, request), submission.session
    assert node.content_version is not None, "judgment found that it holds text"
    if not await _is_of_its_document(submission, node, request):
        return await decline(submission, request, Refusal.OTHER_DOCUMENT)
    update = _read_update(request)
    if update is None:
        return await decline(submission, request, Refusal.NOT_AN_UPDATE)
    is_behind = request.content_version != node.content_version
    is_waited_for = await documents.find_oldest_write(session, node.id) is not None
    try:
        standing = await submission.text.at(session, node.id, node.content_position)
    except DamagedText:
        if not (is_behind or is_waited_for):
            return await decline(submission, request, Refusal.UNREADABLE)
        standing = None  # kept beside, which is to the letter whatever the file is
    if not is_waited_for and standing is not None and (not is_behind or request.content == standing):
        row = TextContent(
            entry_id=node.id,
            size=size_of(request.content),
            mime="text/plain",
            delta=diff_to_delta(standing, after=request.content),
            origin=submission.origin_of(request),
            **_by(submission.user, request),
        )
        outcome = await _acknowledge(submission, await _append_text(submission, row, request.content))
    else:
        outcome = await _keep_beside(submission, request, Refusal.NOT_SEEN)
    await documents.hand_in(session, node.id, request.document, update, submission.user)
    # Of every save, even one that brought nothing: its author's page may have
    # heard of a version whose words it never got, and says that it knows it.
    # So the document may say more than the file does now, and the host owes it
    # a look: it stores, and then the file says what everybody typed. Told at
    # once as well, to save time.
    await documents.owe(session, node.id)
    submission.told.pulls.add(name_room(node.id, request.document))
    return outcome


LONGEST_UPDATE = 16 * 2**20
"""The most characters `Save.update` may have, as it is sent: 16,777,216
characters of base64, which are at most 12,582,912 bytes of the Yjs update
itself. A browser holds a save to the same number, counted in the same thing.
Whoever typed all of a course's text in one go is far below that."""


def _read_update(request: Save) -> bytes | None:
    """None for one that can't be kept."""
    if len(request.update) > LONGEST_UPDATE:
        return None
    try:
        return b64decode(request.update, validate=True)
    except ValueError:  # not only `binascii.Error`: letters that aren't ASCII
        return None


async def _is_of_its_document(submission: Submission, node: Node, request: Save) -> bool:
    """Whether a save was typed in the document that the file has, which begins
    now if the file had none and is at the version it is named for."""
    session = submission.session
    name = await documents.find_name(session, node.id)
    if name is None and request.document == node.content_version:
        await documents.begin(session, node.id, request.document)
        return True
    return name == request.document


async def _hand_in_for_later(submission: Submission, request: Save) -> None:
    """What was typed in a file that somebody deleted: it is in the file once
    that is back (`_apply_undelete`), though its author's page may be gone by
    then, or thinks that the host has given it to the file."""
    node, update = await submission.node(request.id), _read_update(request)
    if node is None or node.content is None or node.content.kind is not Kind.TEXT or update is None:
        return
    if await _is_of_its_document(submission, node, request):
        await documents.hand_in(submission.session, node.id, request.document, update, submission.user)


async def hold_document(
    submission: Submission,
    entry_id: UUID,
    *,
    state: bytes,
    text: str,
    revision: int,
    quiet: bool,
    absorbed: Collection[UUID] = (),
    wrote: UUID | None = None,
) -> Outcome | None:
    """Store what the host says the file's document is, which the file has.

    THE HOST'S RULE IS ITS OWN. Its document is stored when it is still the
    file's (the caller found it by name) and its revision is newer. Once nobody
    is typing (`quiet`), what it says becomes what the file says, if the file
    says something else and nothing waits that the host has not absorbed: a
    save still waiting says more than the document does, and so does a write
    that the host has not made of it (`wrote` says which one this state has). The host does not
    have to have seen the head, as a person's save does: its document holds
    every update it was handed, which is what it answers for.

    That version is a merge (`Origin.MERGE`) and has no author: it was on
    nobody's screen when it was made.

    WHAT IT OWES (`documents.owe`). Stored while people type, the document
    says what is no version yet, and the host owes it a quiet store, which it
    may die before. A quiet one with nothing waiting pays everything.

    A REPLAY when the file says this already and it was the host that made it
    so: its last store may have been committed and never answered, and then
    nobody heard of that version (`main._tell_again`)."""
    session = submission.session
    if not await documents.store(
        session, entry_id, state=state, revision=revision, absorbed=absorbed, wrote=wrote
    ):
        return None
    node = await submission.node(entry_id)
    assert node is not None and node.content_version is not None, "only a file that holds text has a document"
    if not quiet:
        await documents.owe(session, entry_id, afresh=True)
        return None
    if node.deleted or await documents.is_any_waiting(session, entry_id):
        return None
    await documents.settle(session, entry_id)
    try:
        standing = await submission.text.at(session, entry_id, node.content_position)
    except DamagedText as damage:
        _log.error("entry %s: what its document says can't be made a version: %s", entry_id, damage)
        return None
    if text == line_feeds(standing):
        newest = await session.get(TextContent, node.content_version)
        is_its_own = newest is not None and newest.origin is Origin.MERGE
        return Outcome(Acknowledgment(), is_replay=True) if is_its_own else None
    row = TextContent(
        id=minted.mint(),
        user_id=None,
        origin=Origin.MERGE,
        entry_id=entry_id,
        size=size_of(text),
        mime="text/plain",
        delta=diff_to_delta(standing, after=text),
    )
    return await _acknowledge(submission, await _append_text(submission, row, text))


async def _content_row(
    submission: Submission,
    entry_id: UUID,
    request: TransactionRequest,
    body: Body | None,
    *,
    base: str,
) -> ContentRow | None:
    if body is None:
        return None
    stamp = {**_by(submission.user, request), "origin": submission.origin_of(request)}
    if isinstance(body, BinaryBody):
        return BlobContent(
            entry_id=entry_id, hash=body.hash, size=body.size, mime=body.mime, **stamp
        )
    size = len(body.content.encode())
    if isinstance(request, Create) and body.content:
        """A create's text is stored once for every file created with it --
        the same starter file in every student's workspace -- and named here
        by digest. The chain reads this row as the insert it replaces."""
        return TextContent(
            entry_id=entry_id,
            size=size,
            mime="text/plain",
            delta=[],
            seed=await store_shared_text(submission.session, body.content),
            **stamp,
        )
    return TextContent(
        entry_id=entry_id,
        size=size,
        mime="text/plain",
        delta=diff_to_delta(base, after=body.content),
        **stamp,
    )


async def _live(submission: Submission, request: TransactionRequest) -> Node:
    """The entry an accepted request names -- judgment has already found it."""
    node = await submission.node(request.id)
    if node is None:
        raise LookupError(
            f"entry {request.id} vanished between judgment and application"
        )
    return node


_APPLICATION: dict[Operation, Callable[[Submission, Any], Awaitable[Outcome]]] = {
    Operation.CREATE: _apply_create,
    Operation.DELETE: _apply_delete,
    Operation.UNDELETE: _apply_undelete,
    Operation.RENAME: _apply_rename,
    Operation.REPARENT: _apply_reparent,
    Operation.MOVE: _apply_move,
    Operation.WRITE: _apply_write,
    Operation.SAVE: _apply_save,
}


# -- dedup, and the two halves joined -------------------------------------------------

def _content_log(body: Body) -> type[ContentRow]:
    return TextContent if body.type is Kind.TEXT else BlobContent


def _writes(request: SubmittedRequest) -> tuple[type[TransactionRow], ...]:
    """Which logs a transaction of this shape lands in.

    This is the same fact `stream.find_event` reads backwards: which logs a
    transaction wrote IS which operation it was. Stated forwards here, it is
    what lets dedup tell a replay from an id reused for something else.
    """
    if isinstance(request, Create):
        placement_tables = (Name, Parent, Deletion)
        if request.content is None:
            return placement_tables  # a folder is born with no content
        return (*placement_tables, _content_log(request.content))
    if isinstance(request, Write):
        return (_content_log(request.content),)
    return {
        Operation.MOVE: (Name, Parent),
        Operation.RENAME: (Name,),
        Operation.REPARENT: (Parent,),
        Operation.DELETE: (Deletion,),
        Operation.UNDELETE: (Deletion,),
        Operation.SAVE: (TextContent,),
    }[request.op]


_SPENT = union_all(
    *(
        select(
            literal(index).label("table"),
            col(table.entry_id).label("entry_id"),
            col(table.user_id).label("user_id"),
            col(table.timestamp).label("timestamp"),
        ).where(named == bindparam("transaction"))
        for index, (table, named) in enumerate(
            (
                *((log, col(log.id)) for log in LOGS),
                *((kept, col(kept.transaction)) for kept in REFUSED_LOGS),
            )
        )
    )
)
"""`_spent_on`'s statement, built once: every request runs it."""


@dataclass(frozen=True)
class Spending:
    """What became of an id that somebody has sent before."""

    by: UUID | None
    """WHOSE IT IS: whoever sent it first, whether that was applied or kept.
    Nobody's, when the documents' host made the version."""

    applied: dict[type[TransactionRow], UUID]
    """Every log it sits in, and the entry each of them names."""


async def _spent_on(submission: Submission, transaction: UUID) -> Spending | None:
    """THE ONE ANSWER to whose an id is and what it was spent on.

    An id is its first sender's from then on, whatever became of what they
    sent: a version of a file, or a text, a name or a place that was refused
    or kept beside. Both are read back by the id (`resolve`, `reconstruct`),
    and a snapshot names either. So nobody else may put anything under it
    (`adjudicate` turns them away before anything is kept), and every reader
    of a kept id can take whatever is there: it is its owner's.

    Across ALL five logs, always, and the five tables beside them. Asking only
    about the logs this request would write is the shape that lets a reused id
    through: an id spent on a rename and presented again as a write finds
    nothing in the content log, looks unspent, and applies -- leaving one
    entry with two properties whose tokens are the same UUID.

    One round trip rather than one per table, because the answer has to span
    tables this request has no other reason to touch.
    """
    rows = (await submission.session.execute(_SPENT, {"transaction": transaction})).all()
    if not rows:
        return None
    first = min(rows, key=lambda row: (row.timestamp, row.table))
    return Spending(
        by=first.user_id,
        applied={LOGS[row.table]: row.entry_id for row in rows if row.table < len(LOGS)},
    )


async def _find_earlier_outcome(
    submission: Submission, request: SubmittedRequest, uses: dict[type[TransactionRow], UUID]
) -> Outcome | None:
    """A transaction id is spent once, on one operation, against one entry.

    A replay is free, and that is the whole point: the client re-presents the
    id it minted and is told the change already happened. But "already
    happened" has to mean THIS change. A create writes name, parent and
    deletion at one id; a rename reusing that id would find its name row,
    match on entry, and be acknowledged without renaming anything -- silent
    divergence, which is the one outcome nothing here may produce.

    So the shape is checked, not just the entry: the logs holding this id must
    be EXACTLY the logs this request would write, and every one of them must
    point at the entry it names. Anything else is a reused id, and is refused
    out loud rather than absorbed.

    Exactly, in both directions. A create writes three logs and a rename one,
    so reuse across them is caught by the sets differing -- but a rename and a
    write share no log at all, and comparing only the logs THIS request writes
    would find nothing and call the id fresh.
    """
    writes = _writes(request)
    if not uses:
        return None
    is_reused = set(uses) != set(writes) or any(
        entry_id != request.id for entry_id in uses.values()
    )
    if isinstance(request, (Delete, Undelete)) and not is_reused:
        # The two write the same log, and say opposite things in it.
        row = await submission.session.get(Deletion, request.transaction)
        is_reused = row is None or row.deleted is not isinstance(request, Delete)
    if is_reused:
        return Outcome(Rejection(reason=Refusal.ID_TAKEN))
    return Outcome(Acknowledgment(), is_replay=True)


async def _is_kept_already(submission: Submission, request: Save) -> bool:
    """A save that was kept beside the file is spent too, as one that became
    what the file says is: sent again, it must not become that now. It has been
    named by a snapshot, and may be long out of date."""
    kept = select(RefusedText.id).where(
        col(RefusedText.transaction) == request.transaction,
        col(RefusedText.entry_id) == request.id,
        col(RefusedText.user_id) == submission.user,
        col(RefusedText.reason) == Refusal.NOT_SEEN,
    )
    return (await submission.session.exec(kept.limit(1))).first() is not None


async def _is_minted_elsewhere(submission: Submission, request: Create) -> bool:
    """An entry id already in use.

    Checked globally rather than within the workspace: a client that can
    assert an id must not learn, from the shape of the refusal, that the id
    exists somewhere it cannot see.
    """
    return (
        await submission.session.get(Entry, request.id) is not None
    )


async def decline(
    submission: Submission, request: SubmittedRequest, reason: str
) -> Outcome:
    """Every refusal leaves this way, so none of them can leave without being
    recorded. What was asked is kept whether or not it was granted -- see
    `refusals`."""
    await refusals.record(submission, request, reason, *_writes(request))
    return Outcome(
        Rejection(reason=reason, version=await _conflicting_version(submission, request))
    )


async def _turn_away(submission: Submission, request: SubmittedRequest) -> Outcome:
    """Somebody sent an id that is somebody else's (`_spent_on`).

    THE ONE REFUSAL THAT KEEPS NOTHING OF WHAT WAS SENT, only that it was
    (`refusals.note_taken_id`). Kept under the id, it would be read back as
    its owner's. And it is nobody's work to lose: ids are random, so a page
    has another person's only by reading it, or by sending an outbox that the
    last person at that browser left, whose own sending is what spent the id
    and is kept already.
    """
    _log.warning(
        "user %s sent %s of %s under transaction %s, which is somebody else's",
        submission.user, request.op, request.id, request.transaction,
    )
    refusals.note_taken_id(submission, request)
    return Outcome(
        Rejection(reason=Refusal.ID_TAKEN, version=await _conflicting_version(submission, request))
    )


def _asks_to_be_kept(request: SubmittedRequest) -> bool:
    return isinstance(request, Write) and request.draft


async def keep_draft(submission: Submission, request: Write) -> Outcome:
    """Recorded beside the refusals, and not applied to anything.

    No judgment runs: a draft is not competing for the file, so there is no
    race for it to lose and no token for it to consume.
    """
    return await _keep_beside(submission, request, Refusal.NOT_SHARED)


async def _keep_beside(submission: Submission, request: Write | Save, why: str) -> Outcome:
    await refusals.record(submission, request, why, *_writes(request))
    return Outcome(Acknowledgment(draft=True))


async def adjudicate(submission: Submission, request: SubmittedRequest) -> Outcome:
    if isinstance(request, (Snapshot, Execute)):
        return await _record(submission, request)
    spending = await _spent_on(submission, request.transaction)
    if spending is not None and spending.by != submission.user:
        return await _turn_away(submission, request)
    if _asks_to_be_kept(request):
        return await keep_draft(submission, cast(Write, request))
    replay = await _find_earlier_outcome(submission, request, spending.applied if spending else {})
    if replay is None and isinstance(request, Save) and await _is_kept_already(submission, request):
        return Outcome(Acknowledgment(draft=True), is_replay=True)
    if replay is not None:
        if isinstance(replay.response, Rejection):
            return await decline(submission, request, replay.response.reason)
        return replay  # a replay after a dropped response: free, by design
    if not submission.writable:
        return await decline(submission, request, Refusal.READ_ONLY)
    if isinstance(request, Create) and await _is_minted_elsewhere(submission, request):
        return await decline(submission, request, Refusal.ID_TAKEN)
    reason = await refusal(submission, request)
    if reason is not None:
        if reason == Refusal.ENTRY_DELETED and isinstance(request, Save):
            await _hand_in_for_later(submission, request)
        return await decline(submission, request, reason)
    return await _APPLICATION[request.op](submission, request)


async def _record(
    submission: Submission, request: Snapshot | Execute
) -> Outcome:
    """A claim, kept, that changes nothing.

    OUT OF THE LOG MACHINERY ENTIRELY, and deliberately: neither of these
    mutates an entry, so neither takes a position, writes a log, or announces
    an event. Running them through it would put them in the stream, where a
    subscriber folding an entry's history would have to learn to ignore them.

    Refused for one thing only -- whether the claim refers to anything. A
    snapshot of no file here, or an execution against a snapshot nobody took,
    is a sentence with no subject. A version named that isn't here is none: it
    may be a save on its way (`records`).
    """
    session = submission.session
    workspace_id = submission.workspace

    if await records.is_recorded(session, request):
        return Outcome(Acknowledgment())  # a replay after a dropped response

    tree = submission.schema.tree
    if isinstance(request, Snapshot):
        differences = await records.differences_in(session, tree, workspace_id, request)
        reason = records.refuses_snapshot(request, differences)
    else:
        differences = []
        reason = await records.refuses_execution(session, tree, workspace_id, request)
    if reason is not None:
        """Not through `decline`: that records what was asked in the refusal
        store, which is shaped around entry properties -- and neither of these
        is one. There is nothing here a later write could be diffed against."""
        return Outcome(Rejection(reason=reason, version=None))

    if isinstance(request, Snapshot):
        session.add(records.snapshot_row(workspace_id, submission.user, request, submission.positions.at))
        await session.flush()  # the row its differences name
        session.add_all(differences or [])
    else:
        session.add(
            records.execution_row(workspace_id, submission.user, request)
        )
    return Outcome(Acknowledgment())


async def snapshot(
    schema: Workspaces, session: AsyncSession, workspace_id: UUID
) -> list[Metadata]:
    return [node.metadata for node in await schema.tree.nodes(session, workspace_id)]
