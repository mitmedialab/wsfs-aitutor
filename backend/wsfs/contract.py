"""The wire shapes, and the only place they are declared.

A second copy of a contract does not stay a copy. There was one, written as
TypeScript beside the architecture notes, and by the time anybody checked it
disagreed with this file about what a draft was. The client's types are
GENERATED from this one (`wsfs/generate_client.py`), so the two cannot
drift without the build saying so.

Identity is client-minted throughout. A transaction id is chosen by the client
before it sends anything, and after the server applies it that same id is the
CAS token for the property it changed -- so a client knows, at mint time and
without a round trip, what token its own work will produce. That is what lets
an outbox chain: each queued item presents the id of the item before it.

Mint with a platform CSPRNG (`crypto.randomUUID()`), never `Math.random()`;
UUIDv7 is preferred for index locality on append-only tables. Mint once and
reuse the same id on every retry -- that is what makes a retry free.
"""

from __future__ import annotations

import enum
import unicodedata
from datetime import datetime
from typing import Annotated, Any, Literal, final
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    Field,
    ValidationError,
    ValidatorFunctionWrapHandler,
    WrapValidator,
    model_validator,
)
from pydantic_core import to_jsonable_python

from utils.storable import storable, with_whole_characters

from .models import Origin, Type

StatedOrigin = Literal[
    Origin.TYPING, Origin.RUN, Origin.QUESTION, Origin.LEAVING, Origin.RESCUE, Origin.WRITE, Origin.RESTORE
]
"""The origins a request may state. `tutor`, `program` and `merge` are the
server's to say: a request stating one is not a request (422), and none of its
batch is judged."""


class Operation(str, enum.Enum):
    """What a submitted request does: its `op`."""

    CREATE = "create"
    DELETE = "delete"
    UNDELETE = "undelete"
    RENAME = "rename"
    REPARENT = "reparent"
    MOVE = "move"
    WRITE = "write"
    SAVE = "save"
    SNAPSHOT = "snapshot"
    EXECUTE = "execute"


class Kind(str, enum.Enum):
    """What a file's content is: text, or the bytes of a blob."""

    TEXT = "text"
    BINARY = "binary"


class Event(str, enum.Enum):
    """What changed, in a stream event: which property of an entry."""

    CREATE = "create"
    NAME = "name"
    PARENT = "parent"
    MOVE = "move"
    DELETE = "delete"
    WRITE = "write"


def to_nfc(name: str) -> str:
    """Unicode normalization belongs at the door, and only here.

    A macOS client's NFD `café` and a Linux client's NFC `café` must
    not become two siblings a user cannot tell apart, and the controller is the
    only participant that sees both.
    """
    return unicodedata.normalize("NFC", name)


EntryName = Annotated[str, AfterValidator(with_whole_characters), AfterValidator(to_nfc)]


# -- requests ---------------------------------------------------------------
#
# NO VALUE OF A FIELD MAY FAIL THE REQUEST IT CAME IN. What a client queued is
# presented whole at every Initialize, so one item that fails it fails it every
# time: nothing behind it is ever stored, and the workspace never opens. A
# value out of bounds is brought to the nearest one there is, or its item is
# refused by itself (`__tests__/unstorable.py`).
#
# DEPARTURE: every request carries `op`. The contract's outbox union is not
# structurally discriminable, so the discriminator is explicit rather than
# guessed at.


FURTHEST_FROM_UTC = 24 * 60 - 1
"""Minutes. Real zones reach UTC-12:00 and UTC+14:00; this only refuses the
values that cannot be a clock at all."""

Offset = Annotated[int, Field(ge=-FURTHEST_FROM_UTC, le=FURTHEST_FROM_UTC)]
"""Minutes EAST of UTC, as `-new Date().getTimezoneOffset()` reports them:
Berlin in summer is +120, Los Angeles is -420."""


def _or_unsaid(value: Any, check: ValidatorFunctionWrapHandler) -> int | None:
    """None for an offset that cannot be one: a clock that is wrong says
    nothing about what was typed."""
    try:
        return check(value)
    except ValidationError:
        return None


def _within_a_column(size: int) -> int:
    return min(max(size, 0), 2**31 - 1)


_LONGEST_LABEL = 255
_Label = Annotated[str, BeforeValidator(storable), AfterValidator(lambda text: text[:_LONGEST_LABEL])]


class TransactionRequest(BaseModel):
    """What every submitted request carries: its transaction, and its entry."""

    transaction: UUID
    """Client-minted. Becomes the primary key of the row this applies, and the
    CAS token the next mutation of that property must present.

    A v7 also says WHEN the client minted it, which is when the user acted --
    so the client-side time of every transaction is already here, and
    `minted.minted_at` reads it back out. See that module for what it is worth
    and what it is not.
    """

    id: UUID
    """The entry. Client-minted too, so a create needs no round trip."""

    offset: Annotated[Offset | None, WrapValidator(_or_unsaid)] = None
    """The client's offset from UTC when it minted this, in minutes.

    ON THE TRANSACTION, not on the connection, and that is the whole point. An
    outbox composed over a week offline is replayed in ONE Initialize, and the
    client that replays it may be in a different zone from the client that
    filled it -- somebody works in Los Angeles on Monday and lands in London on
    Tuesday. A per-connection offset would stamp Tuesday's zone onto Monday's
    work; a per-transaction one keeps each item's own.

    Null means the client said nothing, which is all a server can conclude: the
    id's instant is still known, so the transaction can be shown in the
    READER's zone, just not in the one it was made in.
    """


class TextBody(BaseModel):
    """A file's content as text."""

    type: Literal[Kind.TEXT] = Kind.TEXT
    content: Annotated[str, BeforeValidator(storable)]


class BinaryBody(BaseModel):
    """A file's content as a blob, uploaded first and named by its hash."""

    type: Literal[Kind.BINARY] = Kind.BINARY
    hash: _Label
    """The blob's sha256, in hex. Anything else names bytes never stored."""
    size: Annotated[int, AfterValidator(_within_a_column)]
    """In bytes."""
    mime: _Label


Body = Annotated[TextBody | BinaryBody, Field(discriminator="type")]


class Create(TransactionRequest):
    """Make a file or a folder, with the id the client minted for it.

    The transaction is also the new entry's first version of every property.
    """

    op: Literal[Operation.CREATE] = Operation.CREATE
    type: Type
    name: EntryName
    """What the entry is created as. If a sibling already holds it, the create
    still lands under this name and the controller immediately renames it --
    so the settled name arrives as an ordinary `name` event rather than as a
    surprise inside the create."""
    parent: UUID | None = None
    content: Body | None
    """A file is born with its content; a folder is born with none.

    Required either way, so "empty file" is something a client says
    (`{"type": "text", "content": ""}`) rather than something it omits. An
    entry therefore never exists in a contentless state, which is what lets
    every write present a content token that is really there.
    """

    @model_validator(mode="after")
    def content_belongs_to_files(self) -> "Create":
        """A file has content and a folder none; anything else fails validation."""
        if (self.content is None) is (self.type is Type.FILE):
            raise ValueError("a file is created with content, a folder without")
        return self


class Rename(TransactionRequest):
    """Give an entry a new name, if its name is still `name_version`."""

    op: Literal[Operation.RENAME] = Operation.RENAME
    name: EntryName
    name_version: UUID


class Reparent(TransactionRequest):
    """Put an entry in another folder (None: the workspace's top level), if
    its parent is still `parent_version`."""

    op: Literal[Operation.REPARENT] = Operation.REPARENT
    parent: UUID | None = None
    parent_version: UUID


class SeenVersions(BaseModel):
    """Every token of the entry a delete was looking at.

    Delete is the destructive operation, and the question worth asking is not
    "has the deleted flag moved" -- it almost never has -- but "is this still
    the thing I was told to destroy".
    """

    name_version: UUID
    parent_version: UUID
    deleted_version: UUID
    content_version: UUID | None
    """Required, and null for a folder, which holds none."""


class Delete(TransactionRequest):
    """Delete an entry, if it is still the one `seen_versions` describes."""

    op: Literal[Operation.DELETE] = Operation.DELETE
    seen_versions: SeenVersions


class Undelete(TransactionRequest):
    """Bring a deleted entry back, as it was: its name, its folder, its text
    and its history. A folder brings back what was deleted with it, and not
    what had been deleted from it before.

    NO TOKEN. It asks for the entry to be there, whichever deletion took it
    away, and takes nothing from anybody: there is no change it could be told
    it has not seen. An entry that is there already is acknowledged.

    What stands in its way moves IT, never what is there now. A name taken
    since gives it the next free one, as a create gets (`notes (2).md`), and
    a folder that is gone too puts it at the workspace's top level. A client
    hears of either as a change of place just before the entry is back.
    """

    op: Literal[Operation.UNDELETE] = Operation.UNDELETE


class Move(TransactionRequest):
    """A rename and a reparent as one transaction.

    A filesystem `mv` changes where an entry lives and what it is called at
    once, and doing that as two transactions can half-succeed: the rename
    lands, the reparent is refused, and the entry ends up somewhere nobody
    asked for. This presents both tokens and takes both positions or neither.
    """

    op: Literal[Operation.MOVE] = Operation.MOVE
    name: EntryName
    name_version: UUID
    parent: UUID | None = None
    parent_version: UUID


class Write(TransactionRequest):
    """Store new content for a file, if its content is still `content_version`."""

    op: Literal[Operation.WRITE] = Operation.WRITE
    content_version: UUID
    """Never null: a file is born with content, so there is always a token to
    present. A folder has none, and a write to one is refused for being a
    folder before its token is ever considered."""

    content: Body
    """Carried exactly as a create carries it -- one spelling of content, not
    two. Nesting it also keeps this union flat, which is what lets the schema
    express `op` as a discriminator and a client generate itself from it."""

    draft: bool = False
    """Keep this, and do not make it the file's content.

    For what an editor was showing when its file was deleted, or became
    bytes. The token this presents is NOT consumed.
    """

    origin: StatedOrigin | None = None
    """What the person was doing (`Origin`): `write` for an upload, a paste
    into a file that isn't open or anything else that says the whole file, and
    `restore` for an earlier version brought back. Absent is `write`. Kept with the version, and
    with the text when it is kept beside the file or refused. A write the
    server makes for itself (the tutor's, a program's) is not sent as one of
    these, and says its own."""

    predecessor: UUID | None = None
    """This client's previous write to this entry, if it had one and it lost.

    A HINT ABOUT STORAGE, and nothing else. It cannot make a write land that
    would otherwise be refused, it is not consulted before the answer is
    given, and a value naming nothing the server holds is ignored rather than
    refused. Leaving it out costs only space.

    What it buys: a client whose writes are losing in a row drifts further
    from the accepted head with each one, so recording each refusal as a diff
    against that head stores the whole divergence again every time. Against
    the previous refusal it stores what was typed since. See `refusals`.
    """


class Save(TransactionRequest):
    """What one person's screen said of a file they have open, at one moment.

    KEPT AS IT IS, whatever becomes of it: never merged with what others typed,
    never altered, and never dropped because somebody else typed too. A
    snapshot names it by its transaction (`Snapshot`). The one exception is what
    the database can't hold (`storable`): U+FFFD stands for each U+0000, and for
    half of a surrogate pair.

    It becomes what the file says if its author knew what the file said before
    (`content_version`). Otherwise it is kept beside the file, and answered
    `Acknowledgment.draft`. What everybody typed together is worked out by the
    documents' host (`hocuspocus/`), from `update`.
    """

    op: Literal[Operation.SAVE] = Operation.SAVE
    document: UUID
    """Which document it was typed in: the id of the version that it began at
    (`Metadata.document`). The file may have another by now, with other
    characters though its text is the same. Then this is refused
    (`Refusal.OTHER_DOCUMENT`), or all of the text would be in the file twice."""
    content_version: UUID
    """The newest version of the file that the author's document has all of. Not
    being the file's newest is no reason for a refusal."""
    content: Annotated[str, BeforeValidator(storable)]
    """All of the text on the author's screen."""
    update: str
    """A Yjs update, in base64: all that the author's document has beyond what
    this backend has told their page that it has (an answered save, a document
    that it handed over), whoever typed it and whatever the documents' host
    has of it. More than that does no harm.
    Nobody here reads it: it waits for the host."""
    origin: StatedOrigin | None = None
    """What made the browser save (`Origin`): a pause in `typing`, a `run`, a
    `question` for the tutor, or `leaving` the file; `rescue` when the page
    saves what the document had and the file lacked, which others typed, or
    nobody known. Absent is `typing`. Kept with the version, and with the text
    when it is kept beside the file or refused."""


class SeenEntry(BaseModel):
    """One entry as a snapshot found it: the four tokens that ARE the entry."""

    id: UUID
    name_version: UUID
    parent_version: UUID
    deleted_version: UUID
    content_version: UUID | None = None


class Snapshot(TransactionRequest):
    """A claim that the workspace looked like this.

    NOT A MUTATION. It changes nothing about any entry, so it presents no
    token, cannot conflict, and is not in the event stream. What it can be
    refused for is naming no entry of this workspace. An entry that isn't here
    is left out. A VERSION THAT ISN'T HERE IS KEPT AS NAMED: it may be a save
    that arrives after the snapshot, and reads back as that save's text then,
    whether the save became what the file says, was kept beside it or was
    refused (`ReconstructedEntry.unresolved_versions` until then).

    `id` is inherited and unused: a snapshot is about the workspace rather
    than about one entry. It carries the transaction's own id so that dedup,
    the outbox and `utc_offset` all work exactly as they do for everything
    else.
    """

    op: Literal[Operation.SNAPSHOT] = Operation.SNAPSHOT
    entries: list[SeenEntry]


class Execute(TransactionRequest):
    """One run of one file, against a snapshot, and what came out.

    Refused when the snapshot is unknown, because output whose subject cannot
    be named is not evidence of anything.
    """

    op: Literal[Operation.EXECUTE] = Operation.EXECUTE
    snapshot: UUID
    outputs: Annotated[list[Any], BeforeValidator(storable)] = Field(default_factory=list)
    ok: bool = True


SubmittedRequest = Annotated[
    Create | Delete | Undelete | Rename | Reparent | Move | Write | Save | Snapshot | Execute,
    Field(discriminator="op"),
]
"""Everything a client can submit -- and everything it can queue. Creates are
no longer online-only, because the client already knows the id."""


# -- responses ---------------------------------------------------------------


class Acknowledgment(BaseModel):
    """The request was applied, or had been already: a retry is answered the
    same way. Any events it causes follow on the stream; a `draft` causes none."""

    rejected: Literal[False] = False

    draft: bool = False
    """Recorded, and deliberately not made the file's content.

    Set in answer to a request that asked for it (`Write.draft`), and to a
    `Save` whose author had not seen the file's newest version. It is not a refusal --
    nothing was declined and nothing was lost -- and it is not an ordinary
    acknowledgment either, because NO STREAM EVENT WILL EVER FOLLOW IT. A
    client holding this in its outbox must let it go on this answer, the way
    it does for a rejection.
    """


class Rejection(BaseModel):
    """The request was refused, and changed no entry. `reason` is one of
    `Refusal`'s when a client may have to route on it."""

    rejected: Literal[True] = True
    reason: str
    version: UUID | None = None
    """The property's current token, when the refusal was a lost race: what a
    client rebases onto before retrying."""


Response = Acknowledgment | Rejection


@final
class Refusal:
    """The closed set of typed failures a client may have to route on."""

    PARENT_DELETED = "parent was deleted"
    ENTRY_DELETED = "entry was deleted"
    DELETED_AND_BACK = "entry was deleted and brought back"
    """A delete sent by somebody who saw it before that. What it holds, and
    where it is, are as they saw them."""
    DESTINATION_DELETED = "the destination was deleted"
    NAME_TAKEN = "entry with name already exists within destination"
    ALREADY_RENAMED = "entry was already renamed"
    ALREADY_MOVED = "entry had already been moved"
    ALREADY_WRITTEN = "content was already updated"

    NOT_SHARED = "the client had not shared this"
    """Why a draft is kept rather than applied.

    A reason like the others so that one table holds everything submitted and
    not adopted, and one query answers "what did this client have". It is not
    like the others in what it means: every reason above is the system saying
    no, and this one is the client saying that it only wants the text kept.
    """

    # Failures the contract does not enumerate, each naming something it could
    # otherwise only answer with a lie.
    PARENT_UNKNOWN = "no such parent"
    DESTINATION_UNKNOWN = "no such destination"
    """A folder that never existed is not a folder that was deleted.

    Under server-minted ids the first was impossible, so the contract has no
    word for it. A client that mints its own can name a folder nobody ever
    created -- which is exactly what every create queued behind a REFUSED
    create does -- and answering that with "parent was deleted" would be the
    server describing a deletion that never happened.
    """

    PARENT_NOT_A_FOLDER = "that parent is not a folder"
    DESTINATION_NOT_A_FOLDER = "that destination is not a folder"
    DESTINATION_INSIDE_ENTRY = "the destination is inside the entry"
    BYTES_NEVER_STORED = "content bytes were never stored"
    ENTRY_UNKNOWN = "no such entry"
    ID_TAKEN = "that id is already in use"
    NOT_A_FILE = "content cannot be written to a folder"
    NAME_INVALID = "that name is not permitted"
    TOO_DEEP = "that destination is nested too deeply"
    FOLDER_FULL = "that folder already holds too many entries"
    CREATE_REFUSED = "the create this depends on was refused"

    OTHER_DOCUMENT = "the file has another document now"
    """What was typed is of a document that the file doesn't have, or no longer
    has (`Save.document`). The text is kept, like any that is refused. The
    client opens the document that the file has."""

    NOT_SEEN = "somebody else had changed the file"
    """Why a `Save` is kept beside the file: like `NOT_SHARED`, no refusal."""

    NOT_TEXT = "the file no longer holds text"
    """A save from a file that bytes were written over meanwhile."""

    NOT_AN_UPDATE = "this save can't be read"
    """`Save.update` isn't base64, or is longer than `service.LONGEST_UPDATE`.
    The text is kept all the same."""

    READ_ONLY = "this workspace is read-only for you"
    """The host lets this person read the workspace but not change it.

    Final, like a name already taken: nothing the client could rebase onto
    would change the answer. The refusal is stored like any other, so what
    was typed is kept rather than lost. Snapshots and runs are not changes and
    are never refused for it.
    """

    PINNED = "that file can't be deleted, renamed or moved"
    """A file the app acts on (`watch.py`): its name at the root is how the
    app finds it. Final, like `READ_ONLY`. Its text may still be written."""

    UNREADABLE = "the file's stored text is damaged"
    """What the file says can't be read, so there is nothing to take this
    write's delta against. What was written is kept whole."""

    PATH_OCCUPIED = "something already holds that path"
    """A placement that was told to add and found the path taken.

    Not a conflict: nothing was superseded and there is nothing to rebase
    onto. It is a caller that said "put this here" being told the workspace
    already has an answer for that path -- which is the whole difference
    between `place.place_into(overwrite=False)` and an overwrite, and is
    reported per path so the rest of the placement still lands.

    A path already holding EXACTLY the text asked for never reaches this: it
    comes back `UNCHANGED`, so a call repeated verbatim is still silent.
    """

    UNKNOWN_VERSION = "the version presented was never issued"
    """A different CLASS of failure from the rest. A token is current (accept),
    superseded (an ordinary conflict -- rebase and retry), or was never issued
    at all, which means the client's state is unsound and its only sound move
    is to discard it and re-Initialize. Answering the third as an ordinary
    conflict sends a client into a retry loop it cannot win."""

    @staticmethod
    def describe_modification(*, name: bool, content: bool) -> str:
        what = "content and name" if name and content else "name" if name else "content"
        return f"later versions modified the {what} of the entry"


# -- entries and events -------------------------------------------------------


class Occurrence(BaseModel):
    """When one transaction happened, in both clocks that saw it.

    Two clocks because they answer different questions and disagree for honest
    reasons. `minted_at` is the client's, and it is when the USER acted -- which,
    after a week offline, is the only one that means anything to them. `accepted_at`
    is this server's, and it is when the change entered the workspace and became
    something other clients could see. An offline session makes the gap between
    them days wide, and neither number is the other's approximation.
    """

    minted_at: datetime | None = None
    """UTC, read out of the transaction's UUIDv7 -- see `minted.minted_at`. Null
    when the id is not a v7, which is a client saying nothing about when it
    acted. Client-reported either way, so it is only as good as their clock."""

    offset: Offset | None = None
    """The client's minutes east of UTC as it acted, so `minted_at` can be shown on
    the clock they were actually looking at. Null when they did not say."""

    accepted_at: datetime | None
    """UTC, from this server's clock, at the moment the transaction was applied.
    The trustworthy half of the pair, and the one to reconcile against when a
    client's clock is plainly wrong.

    Nullable but NOT defaulted, and the distinction is the whole of it: the
    client's optimistic overlay needs to be able to say null, so the wire type
    has to admit it -- but nothing on this side may reach that value by
    forgetting to pass one, so there is no default to fall through to.

    Null in exactly one place, and never from the server: a client's own
    optimistic overlay, describing work it has queued and nobody has accepted
    yet. A row in the database was accepted by definition."""


class Metadata(BaseModel):
    """Pure namespace, plus the four tokens the next mutation must present.

    No content descriptor ever appears here: `content_version` names the write
    to fetch, not what it holds.
    """

    id: UUID
    type: Type
    name: str
    parent: UUID | None = None
    deleted: bool | None = None
    name_version: UUID
    parent_version: UUID
    deleted_version: UUID
    content_version: UUID | None = None
    document: UUID | None = None
    """The file's Yjs document (`documents.py`): the id of the version it began
    at. Null while nobody has typed in the file. Its document will then be named
    for `content_version`, if that is text."""
    modified_at: Occurrence
    """When the newest of the four rows above landed -- the entry's mtime.

    Only the newest, and deliberately: every token here IS a transaction id, so
    a client that wants the client-side time of any ONE property reads it out of
    that token itself, with nothing sent. What it cannot derive is the offset
    the client held and the moment this server accepted the work, so that is
    what this carries.
    """


class Versions(BaseModel):
    """One entry, at the transactions a client was looking at.

    Every field but `id` is optional so that a caller can ask about as little
    as it knows. A client replicating a whole filesystem sends all four; one
    asking only what a file held sends `content_version` alone.
    """

    id: UUID
    name_version: UUID | None = None
    parent_version: UUID | None = None
    deleted_version: UUID | None = None
    content_version: UUID | None = None


class OpenedDocument(BaseModel):
    """A file's Yjs document (`documents.py`), as far as it is stored: for a
    browser that can't reach the documents' host."""

    document: UUID
    """The document's name. A browser that has a copy of a document of another
    name merges nothing of the two (`Save.document`)."""
    version: UUID
    """The newest version that the document includes: the one the file is at,
    unless something was written whole over the file that the documents' host
    has yet to merge into the document, and then the one before that."""
    seed: str | None = None
    """The text the document began with, while the host has not stored it yet:
    whoever makes a document of it makes the same characters. Null once
    `updates` begins with everything there was."""
    updates: list[str]
    """Yjs updates, in base64, that make up the document, on top of `seed` if
    there is one."""


class ReconstructionRequest(BaseModel):
    snapshot: UUID
    """The snapshot that named them: what a version reads back as depends
    on who took it and when it got here (`spent.Reader`)."""
    entries: list[Versions]


class Standing(str, enum.Enum):
    """Where one version of a file stands.

    Three, not two, because a draft is neither of the others: not what the
    workspace holds, and not the system declining -- it is what an editor was
    showing when its file was deleted or became bytes, kept because the client
    asked for that. Called a refusal, it would be reported as a failure.
    """

    APPLIED = "applied"
    DRAFT = "draft"
    REFUSED = "refused"


class Version(BaseModel):
    """One thing this file has said, and where that stands."""

    transaction: UUID
    at: Occurrence
    standing: Standing
    kind: Kind

    size: int | None = None
    """Characters for text, bytes for a blob, null when neither is known.

    A refused write is stored as a delta against what came before it, so its
    stored length is the size of an edit script rather than of the file. Null
    says so instead of reporting a number that means something else.
    """

    why: str | None = None
    """The refusal's reason, for a version the system declined. Null for a
    draft that its author asked to have kept. `Refusal.NOT_SEEN` for a draft
    that is a save kept beside the file: what its author's screen said, when
    the file had moved on or a write waited for the documents' host."""

    saved_by: str | None = None
    """Who saved it, as the host shows a person (`watch.People`), for a
    version the workspace accepted. Null for a draft or a refusal, which are
    always the reader's own and shown to nobody else, when the host can't say, and for a version with
    no author (`origin` is `merge`)."""

    origin: Origin | None = None
    """Where it came from. Null only for a version made before versions said."""

    kept: UUID | None = None
    """For a draft or a refusal: the row that keeps it, which its content is
    read by (`GET .../content?kept=`). Not by `transaction`: that names the
    file's version to everybody once anybody's request was applied under it,
    and under one id the reader may have had more than one text kept. Null for
    a version the workspace accepted, which `transaction` names."""


class History(BaseModel):
    versions: list[Version]

    more: bool
    """Whether asking again with an earlier `before` would find any.

    Answered by fetching one more row than was asked for, so saying it costs
    a row rather than a count over the whole history.
    """


class ExecutionRecord(BaseModel):
    """One recorded run, as it is read back."""

    transaction: UUID
    snapshot: UUID
    entry: UUID
    at: Occurrence
    outputs: list[Any]
    ok: bool


class Executions(BaseModel):
    executions: list[ExecutionRecord]


class SnapshotEntry(BaseModel):
    entry: UUID
    name_version: UUID
    parent_version: UUID
    deleted_version: UUID
    content_version: UUID | None = None


class SnapshotRecord(BaseModel):
    snapshot: UUID
    entries: list[SnapshotEntry]


class ReconstructedEntry(BaseModel):
    """What those transactions said -- whichever way each of them went.

    Nothing here says whether a transaction was accepted. That is deliberate:
    the question this answers is what the USER WAS SEEING, and a client shows
    its own queued work before the server has ruled on it. A transaction later
    refused still described the screen at the moment it was taken.
    """

    id: UUID
    name: str | None = None
    parent: UUID | None = None
    deleted: bool | None = None
    content: Body | None = None

    unresolved_versions: list[str] = []
    """Which of the tokens asked about this server has never seen.

    Empty is the answer a caller wants. Anything in it names work that never
    arrived -- still in some client's outbox, or lost with the tab that held
    it -- and a caller replicating a filesystem has to treat that as a hole
    rather than as an entry that had no name.
    """


class ReconstructionResponse(BaseModel):
    entries: list[ReconstructedEntry]


class Location(BaseModel):
    """Where an entry went, and what it is called now."""

    name: str
    parent: UUID | None = None


EVENTS_WITH_A_VALUE = {
    Event.CREATE,
    Event.NAME,
    Event.PARENT,
    Event.MOVE,
    Event.DELETE,
}


class StreamEvent(BaseModel):
    """DEPARTURE: a create's metadata rides in `value`, as every other event's
    payload does. The contract spreads it over the event, where its `type`
    ("file"/"folder") is shadowed by the event's own `type` ("create") and the
    client can no longer tell a file from a folder.

    `transaction` does the job the old `version` field did as well: it is the
    id of the transaction this event announces, which IS the new token for the
    property it changed. On an event for property P, set the value and set P's
    token to `transaction`.
    """

    type: Event
    id: UUID
    transaction: UUID
    value: Metadata | Location | str | UUID | bool | None = None
    document: UUID | None = None
    """On a write, the file's Yjs document (`Metadata.document`). Absent where
    it has none: nobody has typed in it, or it holds bytes now."""
    user: UUID | None = None
    """Who did it. Absent on a write that is nobody's (`origin` is `merge`)."""
    origin: Origin | None = None
    """On an event that brings content (a write, or a create of a file): where
    that version came from."""
    at: Occurrence
    """When the transaction this announces happened. A create's `value` carries
    the same pair as the entry's `modified_at`, because at a birth they are the
    same transaction."""

    def payload(self) -> dict[str, Any]:
        wire = self.model_dump(mode="json", exclude_none=True, exclude={"value"})
        if self.type in EVENTS_WITH_A_VALUE:
            # An explicit null: a parent event's value is None at the root.
            wire["value"] = to_jsonable_python(self.value, exclude_none=True)
        return wire


# -- initialize ----------------------------------------------------------------


class RejectedTransaction(BaseModel):
    transaction: UUID
    reason: str
    version: UUID | None = None


MOST_TRANSACTIONS_PER_INITIALIZE = 10_000
"""An outbox composed offline can be long; it cannot be unbounded."""


class InitializeRequest(BaseModel):
    outbox: list[SubmittedRequest] = Field(
        default_factory=list, max_length=MOST_TRANSACTIONS_PER_INITIALIZE
    )
    """In counter order. Replay depends on it."""


class InitializeResponse(BaseModel):
    """DEPARTURE: `applied_transactions` is transaction ids. The contract echoes back the
    full requests, which the client already holds and evicts by id."""

    token: str
    entries: list[Metadata]
    applied_transactions: list[UUID]
    beside_transactions: list[UUID]
    """Which of `applied_transactions` were kept beside their file, and are not
    what it says: `Acknowledgment.draft`, of each."""
    rejected_transactions: list[RejectedTransaction]


class TextContentResponse(BaseModel):
    type: Literal[Kind.TEXT] = Kind.TEXT
    content: str
    version: UUID
    """The content token this text was fetched at."""


# -- placement -----------------------------------------------------------------


MOST_FILES_PER_PLACEMENT = 1_000
"""How many paths one placement may name.

A generated project is tens of files and an assistant saving its work is
fewer. The cap is not a guess at what anybody needs -- it is here because this
is the one write whose size the caller chooses freely, and an uncapped
mapping is a whole workspace's worth of text in a single body.
"""


class PlacementRequest(BaseModel):
    """Paths, and the text each should hold.

    NO `prune`, and no way to ask for one. Deleting everything a body did not
    name is a thing a host may mean and a client may not, so it stays where
    the host is -- an argument to the in-process `Mounted.place`, never a
    field on the wire. See `PlaceFiles`.
    """

    files: dict[str, str] = Field(
        default_factory=dict, max_length=MOST_FILES_PER_PLACEMENT
    )
    """A `/`-separated path to the text it should hold. Folders along the way
    are created as needed and reused when they are already there."""
