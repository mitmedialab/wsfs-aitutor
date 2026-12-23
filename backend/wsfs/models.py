"""SQLModel tables of record.

An entry is pure identity. Its name, its parent, its deletion and its content
each live in their own append-only table, and each row records the workspace
position it landed at. Current state is therefore not a row anyone overwrites
-- it is the newest row per property -- so history costs nothing extra and the
log cannot drift from the truth.

Identity is minted by the client, and one identifier does three jobs: the id
of a transaction is the primary key of the row it applies, the dedup key that
makes a retry free, and the CAS token the next mutation of that property must
present. A client can therefore predict the token its own work will produce,
which is what lets it compose a whole session's work offline.

Only transactions that were applied are recorded. A refused one changed
nothing, so there is nothing to store: presenting it again re-runs the same
adjudication and produces the same reason (see `service.refusal`).

These rows are also the event stream: one applied transaction takes exactly
one position, and which table its rows are in IS which event it was. There is
nothing else to write, and so nothing that can disagree.

TEXT IS STORED AS DELTAS, each write as the edit from the text before it
(`diff.py`), and reconstructed by folding them (`text.py`). A create is the
one write whose delta would hold its whole text, and the same text is often
created many times -- a starter file, once in every student's workspace -- so
a create's text is stored once, in `SharedText`, and its version row names it
(`TextContent.seed`). Bytes are content-addressed the same way, in the blob
store. Neither changes a version token: one row per version, as ever.

ORDINARY MODULE-LEVEL TABLES, imported where they are used. What this package
owns is the shape; the host owns identity. The one thing these tables need to
know about the host is where its users and workspaces live, because a foreign
key names its target table in the field itself -- and that is two table names,
`USERS` and `WORKSPACES`, rather than any class of the host's. Nothing here
reads a user or a workspace: it stores their ids and scopes queries by them.

The tutor's tables are in `llms/tutor/models.py`, under the same `wsfs_`
prefix.
"""

from __future__ import annotations

from abc import ABC as IsAbstractClass
import enum
from datetime import datetime
from typing import Any, ClassVar, cast
from uuid import UUID

from sqlalchemy import CheckConstraint, Index, LargeBinary, UniqueConstraint, TIMESTAMP
from sqlalchemy.sql.schema import SchemaItem
from sqlalchemy.types import TypeEngine
from sqlalchemy import column, text
from sqlalchemy.dialects.postgresql import JSONB, ExcludeConstraint
from sqlmodel import Field, SQLModel

from database.sqlmodel_utils.associations import (
    ID,
    WithID,
    WithTime,
    ForeignKeyField,
    WithTableName,
    now,
)
from database.sqlmodel_utils.columns import EnumField
from database.sqlmodel_utils.tablenames import tablename
import database.models.metadata  # noqa: F401  (the one registry, before any table below)

from .diff import Delta

USERS = "users"
"""The host's table a `user_id` refers to."""

WORKSPACES = "workspaces"
"""The host's table a `workspace_id` refers to."""


def name_table(part: str) -> type[WithTableName]:
    """`wsfs_<part>`: every table here, and the tutor's, is prefixed so."""
    return tablename("custom", f"wsfs_{part}")


class WithMintedID(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    """A row whose id whoever originated the transaction chose.

    Almost always the client, so that it can predict its own tokens; the
    controller mints one for the work it issues itself.

    Deliberately no default. An id nobody chose on purpose is one no client
    will recognize, so a call site that forgets to pass one has to fail at
    construction rather than quietly diverge.
    """

    id: ID = Field(primary_key=True, nullable=False)
    """No separate index: the primary key is one."""


UNSTAMPED_POSITION = 0


class WithPosition(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    position: int = Field(default=UNSTAMPED_POSITION, nullable=False)
    """Where this landed in its workspace's one ordered stream.

    Stamped by the choke point and nowhere else. The default is the unstamped
    value precisely so that a row which bypassed it cannot reach the database:
    positions start at one.
    """


class Type(str, enum.Enum):
    FILE = "file"
    FOLDER = "folder"


# -- the tables ----------------------------------------------------------------
#
# Every field is declared where it can be read and typed. The abstract bases
# carry what more than one table shares -- what every log row says, what every
# refusal says, what a change and its refusal both say -- so that the tables
# sharing it cannot drift apart.


class Entry(WithMintedID, name_table("entries"), table=True):
    """One tree node's identity. Everything mutable about it is versioned."""

    workspace_id: ID = ForeignKeyField(WORKSPACES)
    type: Type = EnumField(Type, name="wsfs_entry_type")


class ActedRow(  # pyright: ignore[reportUnsafeMultipleInheritance]
    WithMintedID, WithTime, IsAbstractClass
):
    """One thing a client did, keyed by the id it minted for it.

    Everything a transaction carries EXCEPT its place in the stream, because
    that is the one part not every transaction has. A change to an entry takes
    a position; recording a claim about the workspace does not, and must not
    -- see `WithPosition`, and `Execution` below.

    Split out so the two do not each declare `entry_id`, `user_id` and
    `utc_offset` and drift.
    """

    entry_id: ID = ForeignKeyField(Entry, index=False)
    """Not indexed alone: every table that has it leads a composite index
    with it -- `(entry_id, position)` on the logs, `(entry_id, timestamp)`
    on executions."""
    user_id: ID = ForeignKeyField(USERS)

    utc_offset: int | None = Field(default=None, nullable=True)
    """The client's minutes east of UTC when it minted `id`, or null if it did
    not say.

    Not a timezone name. A name would survive a rule change -- Samoa crossing
    the date line, a country abolishing DST -- and would be the better thing to
    store for a time still to come. This is a past one, and for a past instant
    the offset IS the answer: it is what the clock said, whatever any database
    of rules later decides it should have said.
    """


class TransactionRow(  # pyright: ignore[reportUnsafeMultipleInheritance]
    ActedRow, WithPosition, IsAbstractClass
):
    """One applied change to one property of one entry.

    Finding a client's transaction id here is the whole of dedup: the change
    it names already happened, so presenting it again is answered rather than
    applied a second time. It is also the property's current CAS token.

    TWO CLOCKS, ONE NEW COLUMN. `timestamp`, from `WithTime`, is this server's
    -- stamped as the row is applied, and the only time here anybody has a
    reason to believe. The client's is already in `id`: a UUIDv7 carries the
    millisecond it was minted, which is the moment the user acted, and
    `minted.minted_at` reads it back out. Storing that in a column beside the
    primary key would be storing the key's own contents twice, where the two
    can drift. What is genuinely NOT derivable is which clock the client was
    reading, and that is the one thing added below.

    WHO WROTE IT IS KEPT, NOT CASCADED (`RESTRICT`, migration
    0004_authored_rows_restrict). A delta chain is folded through every row
    of a file, whoever wrote it: deleting a user whose rows sat in somebody
    else's file (a shared workspace, a tutor edit) used to take those rows
    with it and leave the chain unreadable. Now the database refuses to
    delete a user who authored any log row; remove their workspaces first,
    or reassign their rows, deliberately.
    """

    user_id: ID = ForeignKeyField(USERS, ondelete="RESTRICT")


def build_position_check() -> CheckConstraint:
    return CheckConstraint("position > 0", name="stamped_by_the_choke_point")


def build_log_constraints(part: str) -> tuple[SchemaItem, ...]:
    """Only a create writes more than one log at a position, which is what
    makes "these rows are one transaction" a fact rather than a
    convention.

    UNIQUE, so that two rows of one property of one entry can never share a
    position. A delta chain is folded in position order, and two deltas at
    one position make the history unreadable; the database now refuses the
    second instead of keeping it."""
    return (
        build_position_check(),
        Index(f"ix_wsfs_{part}_entry_position", "entry_id", "position", unique=True),
    )


class NamePayload(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    """What a change to a name says.

    Split from the log row because a REFUSED rename says exactly the same
    thing -- the name the user wanted -- and the two must not be able to
    describe it differently. The same goes for the three payloads below.
    """

    name: str = Field(nullable=False)


class ParentPayload(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    parent_entry_id: ID | None
    """Absent means the workspace root."""


class Name(TransactionRow, NamePayload, name_table("names"), table=True):
    __table_args__: ClassVar[tuple[SchemaItem, ...]] = build_log_constraints("names")


class Parent(TransactionRow, ParentPayload, name_table("parentage"), table=True):
    parent_entry_id: ID | None = ForeignKeyField(Entry, nullable=True)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = build_log_constraints("parentage")


class DeletionPayload(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    deleted: bool = Field(default=False, nullable=False)
    """Stated, not implied by the row's existence.

    A create appends `False` here, which is what gives a newborn entry a
    deletion token to present -- the same shape as its other three, so nothing
    special-cases "not deleted yet". The field being a flag rather than the
    row being a tombstone also means restoring an entry would be an ordinary
    append of `False`, judged like any other transaction. NOTHING IN THE
    CONTRACT DOES THAT TODAY: `delete` is the only operation that writes here
    and it only ever writes `True`. The field anticipates restore; it does not
    implement it.
    """


class Deletion(TransactionRow, DeletionPayload, name_table("deletions"), table=True):
    __table_args__: ClassVar[tuple[SchemaItem, ...]] = build_log_constraints("deletions")


class ContentPayload(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    size: int = Field(default=0, nullable=False)
    mime: str = Field(default="text/plain", nullable=False)


class TextPayload(ContentPayload, IsAbstractClass):
    delta: Delta = Field(sa_type=JSONB, nullable=False)
    """How this write's text differs from the text it was written against.
    Empty in a `TextContent` row with a `seed`, which stands for the insert
    of that text; read deltas through `text.Text`, never off this column."""


class BlobPayload(ContentPayload, IsAbstractClass):
    hash: str = Field(index=True, nullable=False)


class ContentRow(TransactionRow, ContentPayload, IsAbstractClass):
    pass


class SharedText(name_table("texts"), table=True):
    """Text that files are created with, stored once however many files are.

    A starter file placed in a thousand workspaces is a thousand creates of
    the same text. Each create's version row names its text here by digest
    (`TextContent.seed`) instead of carrying it in its delta, so the text is
    stored once. A clone of a file, and a student creating a file with text
    some other file was created with, name the same row.

    Written by creates only, with `INSERT ... ON CONFLICT DO NOTHING`, and
    never changed: a version token names text that must never change, and a
    digest names exactly one text. Nothing deletes a row. The foreign key from
    `TextContent.seed` refuses a delete while a version names it.
    """

    digest: str = Field(primary_key=True)
    """The text's SHA-256, in lower-case hex, of its UTF-8 bytes."""
    content: str = Field(nullable=False)
    size: int = Field(nullable=False)
    """The text's length in UTF-8 bytes."""


class TextContent(ContentRow, TextPayload, name_table("text_content"), table=True):
    seed: str | None = Field(
        default=None, foreign_key="wsfs_texts.digest", nullable=True
    )
    """The digest of the text this file was created with, for a create whose
    text is stored once in `SharedText`; null for every other write.

    A seeded row's own `delta` is empty: the chain reads it as the insert of
    that text (`text.unseed`), exactly the delta a create would otherwise
    store. Only `TextContent` has this column. A refused create keeps its text
    in its own delta, as every refusal does.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        *build_log_constraints("text_content"),
        CheckConstraint("seed IS NULL OR delta = '[]'::jsonb", name="seed_or_delta"),
    )


class BlobContent(ContentRow, BlobPayload, name_table("blob_content"), table=True):
    __table_args__: ClassVar[tuple[SchemaItem, ...]] = build_log_constraints("blob_content")


class RefusedRow(WithID, WithTime, IsAbstractClass):
    """One transaction the server declined, kept whole.

    The log rows above are what HAPPENED. These are what was ASKED, and they
    exist because a refusal that leaves no trace makes the server a record of
    outcomes rather than of a session: a user's work that lost a
    compare-and-swap would be unrecoverable, and nobody could say afterwards
    what they had been looking at when they asked.

    NOT `WithMintedID`, and not keyed by the transaction. A transaction id is spent
    once on one APPLIED change, but a client whose connection drops re-sends
    the same request, and a request refused twice was genuinely sent twice --
    so the id is an indexed column and repeats are rows. `WithID` mints the
    surrogate.

    NOT `WithPosition` either, which is the point. Positions are the event
    stream and the delta chain, and nothing here is in either: a reader
    folding an entry's history, a subscriber replaying it, and dedup deciding
    whether an id is spent must all be unable to see these rows -- which they
    are, by being in different tables, rather than by remembering to filter.

    NO FOREIGN KEY on `entry_id`. A refused CREATE names an entry that was
    never created, and a constraint would make the one case most worth
    recording the one case that cannot be.
    """

    transaction: ID = Field(index=True, nullable=False)
    user_id: ID = ForeignKeyField(USERS)
    workspace_id: ID = ForeignKeyField(WORKSPACES)
    """Which workspace this was asked of.

    Carried here rather than reached through the entry, because the refusal
    that most needs recording is a CREATE -- and a create that was refused
    left no entry to reach anything through. Without this column a reader
    could not tell whose refusal it was holding, so the only safe answer would
    be to refuse to serve it, which is the whole feature gone.
    """
    entry_id: ID = Field(index=True, nullable=False)
    op: str = Field(nullable=False)
    reason: str = Field(index=True, nullable=False)

    presented_version: ID | None = Field(default=None, nullable=True)
    """The token this request claimed for the property this row is about.

    One token, not the whole `SeenVersions` a delete presents: this row is about one
    property, and the token that matters to it is its own. It is also what
    makes a refused write readable again -- it names the text the delta below
    was taken against.
    """

    utc_offset: int | None = Field(default=None, nullable=True)
    """The client's minutes east of UTC, as on `TransactionRow`."""

    cleared: bool = Field(default=False, nullable=False, index=True)
    """Whether the work in this row has since reached everybody else.

    Only ever set on a DRAFT, and it is what separates two rows that are
    identical in storage and opposite in meaning. A draft was made because one
    client's text had reached nobody; it is cleared when that text has since
    gone out. Uncleared and old means the work exists here and nowhere else.

    OWNED BY THE SERVER, not by the client that made the draft. The case worth
    reporting is the one where that machine never comes back, and a flag kept
    only on the machine dies with it.
    """


class RefusedName(RefusedRow, NamePayload, name_table("refused_names"), table=True):
    pass


class RefusedParent(
    RefusedRow, ParentPayload, name_table("refused_parentage"), table=True
):
    pass


class RefusedDeletion(
    RefusedRow, DeletionPayload, name_table("refused_deletions"), table=True
):
    pass


class RefusedText(
    RefusedRow, TextPayload, name_table("refused_text_content"), table=True
):
    basis: ID | None = Field(default=None, nullable=True)
    """Another refusal this delta was taken against, when there was one.

    A client whose writes are losing in a row diverges further from the
    accepted head with every one, so diffing each against that head stores the
    whole divergence again and again. Diffing against the PREVIOUS REFUSAL
    stores only what the user typed since. The client says which one that was;
    see `refusals.basis`.

    Purely how this row is stored. It has no bearing on what was accepted, and
    could not: by the time this row exists the answer has already been given.
    """


class RefusedBlob(
    RefusedRow, BlobPayload, name_table("refused_blob_content"), table=True
):
    pass


class UnknownEntry(RefusedRow, name_table("unknown_entries"), table=True):
    """A transaction naming an entry this workspace does not have.

    Its own table because there is no entry to attribute it to and no property
    it can be said to be about -- and because a workspace collecting these is
    saying something is wrong, which is easier to notice when they are not
    mixed in with ordinary lost races.
    """


class TakenId(RefusedRow, name_table("taken_ids"), table=True):
    """A transaction id already spent on something else.

    Kept apart for the same reason: this is a client minting badly, not a user
    losing a race, and the two are worth counting separately.
    """


class RefusedTextCache(WithID, name_table("refused_text_cache"), table=True):
    """Derived, never authoritative: one client's newest refused text.

    The anchor `basis` folds against, so the common case -- a run of refusals,
    each diffed against the one before -- costs one delta rather than a walk
    back down the chain. One row per entry per user: keyed by the client too,
    because two clients contesting one file would otherwise evict each other
    exactly when their chains are longest. Deleting the whole table only costs
    time.
    """

    entry_id: ID
    user_id: ID = ForeignKeyField(USERS)
    refusal_id: ID = ForeignKeyField(RefusedText)
    content: str = Field(nullable=False)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("entry_id", "user_id"),
    )


class TextContentCache(WithID, name_table("text_cache"), table=True):
    """Derived, never authoritative: one entry's text as of one write.

    Reconstruction folds deltas, which is linear in an entry's history. This
    row anchors the fold at the newest write so the common read is free and
    older ones are recovered by inverting a few deltas backwards. Made by an
    entry's first write after its create, not by the create: a file nobody
    has written folds one delta from the empty text, and a row here would
    store its text a second time. Deleting the whole table only costs time.
    """

    entry_id: ID = ForeignKeyField(Entry, index=False)  # led by a unique or composite index, which serves as its index
    content_id: ID = ForeignKeyField(TextContent)
    content: str = Field(nullable=False)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("entry_id"),
    )


class Head(name_table("heads"), table=True):
    """Derived: one entry's current state, kept in step with its logs.

    The logs stay the truth and the event stream. This row is what their
    newest rows SAY, written by the choke point (`service.approve`) in the
    same database transaction as the rows themselves, so it is never ahead of
    them or behind them. What it buys is that "the current tree" is an
    indexed read of one row per entry instead of a newest-row-per-property
    computation over every log -- which grew with each file's history -- and
    that the version a compare-and-swap is judged against is one primary-key
    read.

    Rebuildable from the logs at any time (the migration that introduced it
    does exactly that), so it can be checked against them too.
    """

    entry_id: ID = Field(
        primary_key=True,
        foreign_key="wsfs_entries.id",
        ondelete="CASCADE",
        nullable=False,
    )
    workspace_id: ID = Field(
        foreign_key=f"{WORKSPACES}.id", ondelete="CASCADE", nullable=False
    )
    """The entry's, repeated here so that a workspace's tree and a folder's
    children are read off this table alone."""

    name: str = Field(nullable=False)
    name_version: ID = Field(nullable=False)
    name_position: int = Field(nullable=False)
    parent_entry_id: ID | None = Field(default=None, nullable=True)
    parent_version: ID = Field(nullable=False)
    deleted: bool = Field(nullable=False)
    deleted_version: ID = Field(nullable=False)

    content_version: ID | None = Field(default=None, nullable=True)
    content_position: int | None = Field(default=None, nullable=True)
    content_kind: str | None = Field(default=None, nullable=True)
    """`text` or `binary` (`contract.Kind`): which content log holds
    `content_version`. Null for a folder."""
    content_accepted_at: datetime | None = Field(
        default=None, sa_type=TIMESTAMP(timezone=True), nullable=True  # pyright: ignore[reportArgumentType]
    )
    content_offset: int | None = Field(default=None, nullable=True)

    modified_version: ID = Field(nullable=False)
    """The newest transaction that changed anything about this entry, and
    below, when it landed and on what clock: the entry's mtime."""
    modified_accepted_at: datetime = Field(
        sa_type=TIMESTAMP(timezone=True), nullable=False  # pyright: ignore[reportArgumentType]
    )
    modified_offset: int | None = Field(default=None, nullable=True)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_wsfs_heads_siblings", "workspace_id", "parent_entry_id", "name"),
        ExcludeConstraint(
            (column("workspace_id"), "="),
            (text("COALESCE(parent_entry_id, '00000000-0000-0000-0000-000000000000'::uuid)"), "="),
            (column("name"), "="),
            name="wsfs_heads_one_live_name",
            using="btree",
            where=text("NOT deleted"),
            deferrable=True,
            initially="DEFERRED",
        ),
    )
    """A folder's children by name: what name uniqueness, settling and
    `children` ask. Its leading column is also a workspace's whole tree.

    ONE LIVE ENTRY PER NAME PER FOLDER, held by the database at commit. A
    unit of work may hold two for a moment -- a create that collides is
    applied as asked and renamed at the end (`service.settle`) -- which is
    why the check is deferred to commit rather than made per row."""


class WorkspaceHead(name_table("workspace_heads"), table=True):
    """One workspace's last stream position, and the lock its writers take.

    Every unit of work that may change a workspace locks this row first
    (`stream.Positions.lock`) and takes each position from it. So the
    database, not a process, decides who writes a workspace next and which
    number they get: two processes serving one workspace queue on the row
    instead of both believing they are its only writer.
    """

    workspace_id: ID = Field(
        primary_key=True,
        foreign_key=f"{WORKSPACES}.id",
        ondelete="CASCADE",
        nullable=False,
    )
    position: int = Field(nullable=False)


class Room(WithID, name_table("rooms"), table=True):
    """One entry's shared room, as this host knows it.

    A row EXISTING means the room has been created in the collaboration
    service. Nothing deletes a room there, so the row is never wrong about
    that. `collaboration.generation.reset` deletes every row, and starts a
    generation in which each room is made afresh.
    """

    entry_id: ID = ForeignKeyField(Entry, index=False)  # led by a unique or composite index, which serves as its index
    base: ID | None = ForeignKeyField(TextContent, nullable=True, ondelete=None)
    """The stored write the room's text descends from, or null when nobody has
    filled it yet. Null is what `rooms.is_unseeded` reads, and a room judged
    unseeded is seeded again -- so this being wrongly null doubles a file's
    contents. That is why the foreign key refuses a delete rather than
    nulling it."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("entry_id"),
    )


class LocalRoom(name_table("local_rooms"), table=True):
    """A room's whole Yjs document, kept by this backend itself.

    ONLY UNDER `COLLABORATION=none`, where there is no collaboration service
    and `collaboration.Local` stands in for one. Kept in the database rather
    than in the process because `Room` above assumes a room, once created,
    is never lost: a room forgotten by a restart while its row still says
    where it stands would be shown empty, or seeded a second time.
    """

    room: str = Field(primary_key=True)
    document: bytes = Field(sa_type=LargeBinary, nullable=False)
    """The document as one update (pycrdt's `get_update()`), merged as it
    arrives. Empty bytes for a room created and never written."""


class RoomsGeneration(name_table("rooms_generation"), table=True):
    """Which generation of rooms this deployment's are. One row, ever.

    A browser keeps its own copy of each file's document (IndexedDB, see
    `frontend/src/lib/workspace/collaborator.ts`) and merges it into the room
    when the file opens. Right while the room is the one the copy came from;
    wrong once the rooms have been made anew, after a change of
    `COLLABORATION` (see `wsfs.collaboration.generation.reset` and COLLABORATION.md). A
    copy of the old room holds the file's text under identities the new room
    never saw, so merging it puts the whole text in a second time. The
    browser is told this value with the service (`GET /collaboration/token`)
    and drops copies made under any other before it opens a file.
    """

    id: int = Field(default=1, primary_key=True)
    generation: str = Field(nullable=False)
    """Empty until the first reset, then a new uuid at each one."""
    service: str | None = Field(default=None, nullable=True)
    """The service this generation's rooms are in (`COLLABORATION`): claimed by
    the first start after a reset, and null until then. A start under another
    service, with rooms to lose, is refused (`wsfs.collaboration.generation.claim`)."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        CheckConstraint("id = 1", name="one_generation"),
    )


class LooseBlob(WithID, WithTime, name_table("loose_blobs"), table=True):
    """Bytes a workspace holds WITHOUT them being a file in it.

    A picture pasted onto a whiteboard, a figure the tutor drew, the picture
    of a board the tutor was shown. They live in the blob store like any
    file's bytes; this row is what makes them THIS workspace's, which is what
    `is_blob_referenced` asks before serving a blob back. One row per upload, so
    the same bytes used twice are two rows -- the second is a record that it
    happened, and costs no storage.
    """

    workspace_id: ID = ForeignKeyField(WORKSPACES, index=False)  # led by a unique or composite index, which serves as its index
    user_id: ID = ForeignKeyField(USERS)
    hash: str = Field(nullable=False, index=True)
    purpose: str = Field(nullable=False)
    """What it was for: `board`, `figure`, `board-view`."""
    size: int = Field(nullable=False)
    mime: str = Field(nullable=False)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_wsfs_loose_blobs_whose", "workspace_id", "hash"),
    )


class EntryClone(WithID, WithTime, name_table("cloned_entries"), table=True):
    """One entry copied out of another workspace, and where it came from.

    A clone COPIES rather than shares: the target gets its own entries, its
    own logs and its own positions, because two workspaces sharing a log
    would be one workspace with two names -- a write in either would appear
    in both, which is the opposite of what somebody cloning a workspace
    wants. What is genuinely lost by copying is the provenance, and that is
    the whole of what this table keeps.

    ONE ROW PER ENTRY, not one per clone. "Where did this file come from" is
    the question worth answering, and it is asked of a file; a row holding a
    list would make it a scan. The clone as a whole is recoverable from these
    -- same source, same target, same timestamp -- and is not itself a thing
    anything here needs to name.

    NOT `WithMintedID`, and not in the event stream. Cloning appends ordinary
    creates through the ordinary choke point, so the target's stream already
    says everything that happened to it; this row is a note ALONGSIDE that
    work, and a subscriber folding an entry's history must not see it.
    """

    source_workspace_id: ID = ForeignKeyField(WORKSPACES, index=False)  # led by a unique or composite index, which serves as its index
    target_workspace_id: ID = ForeignKeyField(WORKSPACES)
    """Both named directly. A source entry can be reached through its own
    entry row, but the workspace it was read from is what a caller asks
    about -- "what came out of that workspace" is a question about the
    workspace, and a join to answer it would be a join every time."""

    source_entry_id: ID = ForeignKeyField(Entry)
    target_entry_id: ID = ForeignKeyField(Entry, index=False)  # led by a unique or composite index, which serves as its index
    user_id: ID = ForeignKeyField(USERS)
    """Whoever the clone was performed on behalf of. Every create this wrote
    into the target is attributed to them, and so is this."""

    source_content_version: ID | None = Field(default=None, index=True, nullable=True)
    """The write the copy was taken at, or null for a folder.

    WHAT THIS ROW IS FOR, beyond saying which file: a clone is a copy of a
    MOMENT, and the source keeps moving afterwards. Without this a caller can
    say the two files are related and nothing about how far apart they have
    since drifted.

    NO FOREIGN KEY, and it is the one column here without one: content lives
    in two logs -- text and blob -- and a column cannot point at whichever of
    them holds this write. The alternative is two nullable columns of which
    exactly one is ever set, which is a constraint nothing would enforce
    either.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("target_entry_id"),
        Index(
            "ix_wsfs_cloned_from",
            "source_workspace_id",
            "target_workspace_id",
        ),
    )
    """An entry is cloned FROM many things and INTO exactly one, so the
    target side is unique and the source side is merely indexed. The pair
    index is what makes "everything that came out of that clone" a seek."""


class WorkspaceSnapshot(WithMintedID, WithTime, name_table("snapshots"), table=True):
    """The workspace as one person had it on screen, at one moment: for a run,
    the code that ran; for a question, the code it was about. Keyed by the
    transaction that took it.

    ONE NUMBER, NOT A LIST OF FILES. The logs keep every version of every
    entry and no row of them is ever deleted, so "the workspace at position
    812" is already on record (`tree.Tree.nodes_at`). What the logs cannot
    say is where a screen differed from the server at that moment -- typing
    kept as a draft, somebody else's change not yet received. Each such file
    is a `SnapshotDifference`, and there are usually none: so a snapshot of a
    thousand files costs one row. `records.workspace_at` puts the two together.

    NOT `WithPosition`, and not one of the logs. That is the place a change
    took in the stream, and taking a snapshot changes nothing: `position` here
    is the place of the newest change it could have seen.
    """

    user_id: ID = ForeignKeyField(USERS)
    workspace_id: ID = ForeignKeyField(WORKSPACES)

    position: int = Field(nullable=False)
    """The workspace's position when this was recorded: 0 before any change."""


class SnapshotDifference(name_table("snapshot_differences"), table=True):
    """One file a snapshot had otherwise than the server did at its position.

    THE FOUR TOKENS, not just the content one. Together they ARE the entry:
    what it is called, where it lives, whether it is gone, and what it holds.
    Any may name a draft or a write that was refused, which is why none is a
    foreign key: a version lives in one of ten tables.

    ALL FOUR NULL when the server had the file and the snapshot did not name
    it: a file made elsewhere that had not arrived yet.
    """

    snapshot_id: ID = Field(
        primary_key=True, foreign_key="wsfs_snapshots.id", ondelete="CASCADE", nullable=False
    )
    entry_id: ID = Field(
        primary_key=True, foreign_key="wsfs_entries.id", ondelete="CASCADE", index=True, nullable=False
    )

    name_version: ID | None = Field(default=None, nullable=True)
    parent_version: ID | None = Field(default=None, nullable=True)
    deleted_version: ID | None = Field(default=None, nullable=True)
    content_version: ID | None = Field(default=None, nullable=True)


class Execution(ActedRow, name_table("executions"), table=True):
    """One run of one file, and what came out of it.

    KEYED BY THE TRANSACTION that recorded it, like every other client-minted
    thing here, so replaying an outbox cannot record the same run twice.

    `ActedRow` RATHER THAN `TransactionRow`, and the difference is exactly
    `WithPosition`. A position is a place in the workspace's one ordered stream
    of CHANGES, stamped at the choke point and seeded from the highest one in
    the logs. Running a file changes nothing, so taking a position would put a
    number in that sequence that the stream never emits and the controller's
    counter never sees -- a gap at best, and a collision once the counter is
    reseeded from logs this row is not in.

    Everything else a transaction carries, it carries: its own id, who, when,
    and which clock they were reading.

    AGAINST A SNAPSHOT, which is the whole reason snapshots became a thing the
    server knows about. Output is only evidence if you can say what it was
    evidence ABOUT, and "this file at this version, in a workspace that looked
    like this" is that. Without it an execution is a paragraph of text with no
    claim attached.
    """

    snapshot: ID = ForeignKeyField(WorkspaceSnapshot)

    workspace_id: ID = ForeignKeyField(WORKSPACES)
    """Named directly, unlike the logs, which reach it through their entry.

    These are read per workspace -- everything this person ran here -- and a
    join to answer that would be a join every time.
    """

    outputs: list[Any] = Field(default_factory=list, sa_type=JSONB, nullable=False)
    """What the kernel produced, as it produced it.

    Opaque on purpose: the shape belongs to whatever ran the code, and a
    server that parsed it would have to be changed every time a kernel learned
    a new kind of output.
    """

    ok: bool = Field(default=True, nullable=False)
    """Whether it ended without raising.

    A column rather than something to be read out of `outputs`, because "show
    me the runs that failed" is a question worth answering with an index
    instead of a scan through JSON.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_wsfs_executions_entry_time", "entry_id", "timestamp"),
    )
    """Newest-first for one file is the only way these are ever read."""


class StreamToken(name_table("stream_tokens"), table=True):
    """Single-use, position-bound credential minted by Initialize."""

    token: str = Field(primary_key=True)
    user_id: ID = ForeignKeyField(USERS)
    workspace_id: ID = ForeignKeyField(WORKSPACES)
    position: int = Field(nullable=False)
    expires_at: datetime = Field(
        # SQLModel annotates sa_type as `type[Any]` but hands it to Column(),
        # which takes an instance just as happily.
        sa_type=cast(type[TypeEngine[Any]], TIMESTAMP(timezone=True)),
        nullable=False,
    )


# -- the tables, grouped -------------------------------------------------------

LOGS: tuple[type[TransactionRow], ...] = (
    Name,
    Parent,
    Deletion,
    TextContent,
    BlobContent,
)
"""The five append-only logs, which are also the event stream."""

CONTENT: tuple[type[ContentRow], ...] = (TextContent, BlobContent)

REFUSED_LOGS: tuple[type[RefusedRow], ...] = (
    RefusedName,
    RefusedParent,
    RefusedDeletion,
    RefusedText,
    RefusedBlob,
)
"""The same five properties, for transactions that were declined.

In the same order as `LOGS`, and paired with it by `service._writes`: a
refusal records the logs its operation WOULD have written, so a refused move
leaves a name and a parent exactly as an accepted one would have.
"""

REFUSED_CONTENT: tuple[type[RefusedRow], ...] = (RefusedText, RefusedBlob)

_REFUSED_FOR: dict[type[TransactionRow], type[RefusedRow]] = dict(
    zip(LOGS, REFUSED_LOGS, strict=True)
)


def find_refused_table(log: type[TransactionRow]) -> type[RefusedRow]:
    """The refused table paired with one log.

    By POSITION in the two tuples, so a property added to one and not the
    other stops this module importing rather than silently recording nothing.
    """
    return _REFUSED_FOR[log]


class WatchedFile(WithID, name_table("watched_files"), table=True):
    """Where one watched file stands (`watch.py`): the version last looked
    at, the version in effect, and what was wrong with the first when they
    differ.

    Derived: rebuilt by checking the file again, never by reading this. The
    row is what an editor shows; nothing decides anything by it."""

    workspace_id: ID = ForeignKeyField(WORKSPACES, index=False)  # led by a unique or composite index, which serves as its index
    name: str = Field(nullable=False)
    checked_version: UUID | None = Field(default=None, nullable=True)
    """The content version last checked. Null when there was no such file,
    or it held bytes."""
    in_effect: UUID | None = Field(default=None, nullable=True)
    """The version whose values hold. Null when none has taken effect."""
    in_effect_since: datetime | None = Field(
        default=None, sa_type=TIMESTAMP(timezone=True), nullable=True  # pyright: ignore[reportArgumentType]
    )
    """When that version took effect."""
    problems: list[dict[str, Any]] = Field(
        default_factory=list, sa_type=JSONB, nullable=False
    )
    """What is wrong with `checked_version`, as `watch.Problem`s. When none of
    them blocks, it is in effect and these are notes."""
    checked_at: datetime = Field(
        default_factory=now, sa_type=TIMESTAMP(timezone=True), nullable=False  # pyright: ignore[reportArgumentType]
    )

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("workspace_id", "name"),
    )


TABLES: tuple[type[SQLModel], ...] = (
    Entry,
    SharedText,
    *LOGS,
    *REFUSED_LOGS,
    UnknownEntry,
    TakenId,
    TextContentCache,
    Head,
    WorkspaceHead,
    RefusedTextCache,
    StreamToken,
    Room,
    LocalRoom,
    RoomsGeneration,
    WorkspaceSnapshot,
    SnapshotDifference,
    Execution,
    EntryClone,
    LooseBlob,
    WatchedFile,
)
"""Everything the file system owns -- for create_all, or a migration. The
tutor's tables are `llms.tutor.models.TABLES`."""
