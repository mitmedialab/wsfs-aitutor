"""Each file's Yjs document, kept as bytes that nobody here reads.

WHO READS THEM is the documents' host (`hocuspocus/`) and each browser. The host
puts together what everybody types, and says what the document says then
(`service.hold_document`). Here is where it is stored, so that the host may stop
at any moment and lose nothing.

A DOCUMENT IS NAMED FOR THE VERSION IT BEGAN AT, and begins as that version's
text. Everybody makes the same characters of the same text and name, so a
browser may open a file and type in it before the host or this backend knows
that it has a document. The first save or load that names one makes its row
(`models.FileDocument`), if it began at what the file says now. A document of
any other version is not the file's: merged with the file's, all of the text
would be there twice.

IT ENDS when bytes are written over the text. Text written after that is
another version, and begins another document.

WHAT BROWSERS BRING with their saves (`models.DocumentUpdate`) is stored in the
save's own transaction, and stays until the host says that its state has it. A
save is safe from then on whether the host is there or not.

WHAT IS WRITTEN WHOLE over a file with a document (a program, the tutor, a
restored version) is a version at once, with no word to the host, and waits here
as a row too (`wait_for_merge`): the version, and the one it replaced. The host
makes of the document what the writer made of the file, and says so when it
stores that (`store`, `wrote`). Until then nobody's save becomes what the file
says (`service._apply_save`): a page that has not got the write would put the
old text back.

WHAT THE HOST OWES A DOCUMENT is a fact here, and not a message on its way
(`FileDocument.owed_since`, `owe`). The file may say something that the host
has not looked at, or the document something that is no version yet: after a
save became what the file says, after an undelete, after a write from outside,
and after the host stored while people were typing. It is said in the
transaction that makes it so, and unsaid only when the host stores what the
document says once nobody is typing, with nothing waiting (`settle`). The host
is told at once too (`host.Errands`), which only saves time: it asks for what
it owes (`list_waiting`) until it owes nothing.

Everything here that writes is asked in a transaction that holds the
workspace's lock (`stream.Positions`).
"""

from __future__ import annotations

import re
from base64 import b64encode
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import case, func, literal_column, null
from sqlalchemy import select as select_columns
from sqlalchemy import update as change
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlmodel import col, delete, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.sqlmodel_utils.associations import now

from .models import DocumentUpdate, Entry, FileDocument, Head, TextContent, Waiting
from .host import HandedIn, StoredDocument
from .text import Text

_LINE_END = re.compile(r"\r\n?")

NOTHING = frozenset({b"", b"\x00\x00"})
"""Yjs updates with nothing in them. A save has one when the host was sent
everything already."""


def line_feeds(text: str) -> str:
    """`text` with "\\n" at the end of every line, which is how lines end in an
    editor (`frontend/src/lib/line-ends.ts`) and so in a document. The file
    itself stays as it is until somebody writes it."""
    return _LINE_END.sub("\n", text)


@dataclass(frozen=True)
class WaitingDocument:
    """A document that the host owes a look (`list_waiting`)."""

    entry: UUID
    name: UUID
    since: datetime
    """How long it has: the oldest of what waits for it."""


async def find_name(session: AsyncSession, entry: UUID) -> UUID | None:
    """The file's document. None when nobody has typed in the file."""
    return (await session.exec(select(FileDocument.name).where(col(FileDocument.entry_id) == entry))).first()


async def find_names(session: AsyncSession, entries: set[UUID]) -> dict[UUID, UUID]:
    """`find_name`, of many: those that have none are left out."""
    if not entries:
        return {}
    rows = await session.exec(
        select(FileDocument.entry_id, FileDocument.name).where(col(FileDocument.entry_id).in_(entries))
    )
    return dict(rows.all())


async def begin(session: AsyncSession, entry: UUID, version: UUID) -> None:
    """Give the file the document that begins at `version`, which is its newest
    and holds text. It has none."""
    session.add(FileDocument(entry_id=entry, name=version))
    await session.flush()


async def end(session: AsyncSession, entry: UUID) -> UUID | None:
    """The file's document is over: which one it was, if it had one. What was
    still waiting for the host goes too. The text of each save stays."""
    name = await find_name(session, entry)
    if name is not None:
        await session.exec(delete(DocumentUpdate).where(col(DocumentUpdate.entry_id) == entry))
        await session.exec(delete(FileDocument).where(col(FileDocument.entry_id) == entry))
    return name


async def hand_in(session: AsyncSession, entry: UUID, name: UUID, update: bytes, user: UUID) -> None:
    """Keep what a browser brought until the host has it."""
    if update in NOTHING:
        return
    session.add(DocumentUpdate(entry_id=entry, name=name, kind=Waiting.UPDATE, update=update, user_id=user))
    await session.flush()


async def wait_for_merge(session: AsyncSession, entry: UUID, name: UUID, *, base: UUID, after: UUID, user: UUID) -> None:
    """Keep that the version `after` was written whole over `base`, until the
    host has made the same change in the document."""
    session.add(DocumentUpdate(entry_id=entry, name=name, kind=Waiting.WRITE, base=base, after=after, user_id=user))
    await session.flush()


_OLDEST_WRITE_WITH_IT = (
    select(DocumentUpdate.base)
    .where(
        col(DocumentUpdate.entry_id) == col(FileDocument.entry_id),
        col(DocumentUpdate.name) == col(FileDocument.name),
        col(DocumentUpdate.kind) == Waiting.WRITE,
    )
    .order_by(col(DocumentUpdate.id))
    .limit(1)
    .correlate(FileDocument)
    .scalar_subquery()
)
"""The version before the oldest write that the document it is read with has
yet to be given. Null when no write waits."""

_INCLUDED_WITH_IT = case(
    (col(Head.deleted), null()), else_=func.coalesce(_OLDEST_WRITE_WITH_IT, col(Head.content_version))
)
"""The newest version of the file's text that its document includes, once
that has what is stored of it and every update that waits: the version
before the oldest write that waits, and the file's newest when none does.
Null for a deleted file. Read with the document's row and the file's head
(`_of_document`).

WHY THAT ONE. Every version is made by a save, by the host, or by a write
from outside. A save hands in all that its author's document had beyond
what this backend had told that page it has, whoever typed it
(`RoomStore.#beyond` in the browser). That the host sent a page somebody's
words says nothing of what is stored here, so a save whose text has them
brings them too, and the host may die before it stores them: every word of
a save is in what is stored or in an update that waits. The host's version
is its own state. A write waits as a row until the host has made it of the
document, and the versions after it are not included until then."""

_WAITING_WITH_IT = (
    select(
        func.coalesce(
            func.json_agg(
                aggregate_order_by(
                    func.json_build_object(
                        "id",
                        col(DocumentUpdate.id),
                        "key",
                        col(DocumentUpdate.key),
                        "kind",
                        col(DocumentUpdate.kind),
                        "update",
                        func.encode(col(DocumentUpdate.update), "base64"),  # with line ends, which `_handed_in` takes out
                        "base",
                        col(DocumentUpdate.base),
                        "after",
                        col(DocumentUpdate.after),
                    ),
                    col(DocumentUpdate.id),
                )
            ),
            literal_column("'[]'::json"),
        )
    )
    .where(
        col(DocumentUpdate.entry_id) == col(FileDocument.entry_id), col(DocumentUpdate.name) == col(FileDocument.name)
    )
    .correlate(FileDocument)
    .scalar_subquery()
)
"""Everything that waits for the document of the row it is read with, oldest
first: what browsers brought, and every write (`_handed_in`)."""


def _handed_in(waiting: list[dict[str, Any]]) -> list[HandedIn]:
    return [
        HandedIn.model_validate(one | {"update": one["update"] and one["update"].replace("\n", "")}) for one in waiting
    ]


async def _of_document(session: AsyncSession, entry: UUID, name: UUID | None, *columns: Any) -> Any | None:
    """These of the file's document, and of `name` only when one is given, all
    as they were at one moment. None when the file has no such document."""
    named = () if name is None else (col(FileDocument.name) == name,)
    return (
        await session.execute(
            select_columns(*columns)
            .select_from(FileDocument)
            .join(Head, col(Head.entry_id) == col(FileDocument.entry_id))
            .where(col(FileDocument.entry_id) == entry, *named)
        )
    ).first()


async def claim(session: AsyncSession, entry: UUID, name: UUID, loader: UUID) -> None:
    """The host `loader` has the document from now on: it is about to be given
    what is stored of it, and only it may store it (`is_loaded_by`). Nothing for
    a document that it has already, or that the file doesn't have.

    WHY ONLY THE LAST THAT LOADED. A host dies with a store on its way that has
    a write in it (`wrote`). The next host loads the document, finds the write
    still waiting and will make it of the document with characters of its own.
    Were the dead one's store taken then, the write would be in the document
    twice: in the state, and by the second host's hand. A revision can't tell:
    the dead host's is the newer one, the other has stored nothing yet.

    THE ROW IS LOCKED until the caller commits, and a store locks it before it
    does anything (`is_loaded_by`). So a store is either done before this, and
    the caller reads its state after, without the write; or it comes after,
    and is refused."""
    await session.execute(
        change(FileDocument)
        .where(
            col(FileDocument.entry_id) == entry,
            col(FileDocument.name) == name,
            col(FileDocument.loader).is_distinct_from(loader),
        )
        .values(loader=loader)
        .execution_options(synchronize_session=False)
    )


async def is_loaded_by(session: AsyncSession, entry: UUID, loader: UUID) -> bool:
    """Whether this host is the last that loaded the file's document
    (`claim`). The row is locked until the caller commits: nobody loads it
    while it is stored."""
    held = await session.execute(
        select_columns(col(FileDocument.loader)).where(col(FileDocument.entry_id) == entry).with_for_update()
    )
    return held.scalar_one_or_none() == loader


async def find_oldest_write(session: AsyncSession, entry: UUID) -> UUID | None:
    """The version before the oldest write that the document has yet to be
    given. None when no write waits."""
    row = await _of_document(session, entry, None, _OLDEST_WRITE_WITH_IT)
    return None if row is None else row[0]


async def read(session: AsyncSession, text: Text, entry: UUID, name: UUID) -> StoredDocument | None:
    """The file's document `name` as it is stored. None when it has no such one:
    it may have got another since the name was read.

    Raises `text.DamagedText` for one that is still the text it began with, when
    that can't be read."""
    # In ONE statement, which sees one moment: loading takes no lock. Read apart,
    # a store in between gives either a state without updates that it let go of,
    # or a write that waits beside a state that has it, which the host would
    # then make of the document a second time. So whatever is listed here is
    # not in this state.
    row = await _of_document(
        session,
        entry,
        name,
        col(FileDocument.state),
        col(FileDocument.revision),
        _WAITING_WITH_IT,
        _INCLUDED_WITH_IT,
    )
    if row is None:
        return None
    state, revision, waiting, included = row
    return StoredDocument(
        state=None if state is None else b64encode(state).decode(),
        seed=await read_seed(session, text, entry, name) if state is None else None,
        revision=revision,
        updates=_handed_in(waiting),
        includes=included,
    )


async def find_included(session: AsyncSession, entry: UUID) -> UUID | None:
    """The newest version that the file's document includes
    (`_INCLUDED_WITH_IT`). None for a deleted file, and for one with no
    document."""
    row = await _of_document(session, entry, None, _INCLUDED_WITH_IT)
    return None if row is None else row[0]


async def read_seed(session: AsyncSession, text: Text, entry: UUID, name: UUID) -> str:
    """The text that the document `name` began with."""
    position = (
        await session.exec(
            select(TextContent.position).where(col(TextContent.id) == name, col(TextContent.entry_id) == entry)
        )
    ).one()
    return await text.at(session, entry, position)


async def is_any_waiting(session: AsyncSession, entry: UUID) -> bool:
    """Whether anything waits that the host has not said its state has."""
    rows = await session.exec(select(DocumentUpdate.id).where(col(DocumentUpdate.entry_id) == entry).limit(1))
    return rows.first() is not None


async def list_updates(session: AsyncSession, entry: UUID, name: UUID) -> list[HandedIn]:
    """Everything that waits for the host to say that its state has it, oldest
    first (`_WAITING_WITH_IT`)."""
    row = await _of_document(session, entry, name, _WAITING_WITH_IT)
    return [] if row is None else _handed_in(row[0])


async def store(
    session: AsyncSession,
    entry: UUID,
    *,
    state: bytes,
    revision: int,
    absorbed: Collection[UUID] = (),
    wrote: UUID | None = None,
) -> bool:
    """Store what the host says the document is now, and let go of what that
    has, each by its key: the updates `absorbed`, and the one write `wrote`.
    `absorbed` lets no write go, nor `wrote` an update: a write is in the state
    only once the host says so as a write. A key of nothing that waits lets
    nothing go. Nothing of it when something newer is stored, which may not
    have them. Answers whether it was stored."""
    changed = await session.execute(
        change(FileDocument)
        .where(col(FileDocument.entry_id) == entry, col(FileDocument.revision) < revision)
        .values(state=state, revision=revision)
        .returning(col(FileDocument.entry_id))
        .execution_options(synchronize_session=False)
    )
    if changed.first() is None:
        return False
    if absorbed:
        await session.exec(
            delete(DocumentUpdate).where(
                col(DocumentUpdate.entry_id) == entry,
                col(DocumentUpdate.key).in_(absorbed),
                col(DocumentUpdate.kind) == Waiting.UPDATE,
            )
        )
    if wrote is not None:
        await session.exec(
            delete(DocumentUpdate).where(
                col(DocumentUpdate.entry_id) == entry,
                col(DocumentUpdate.key) == wrote,
                col(DocumentUpdate.kind) == Waiting.WRITE,
            )
        )
    return True


async def owe(session: AsyncSession, entry: UUID, *, afresh: bool = False) -> None:
    """The host owes the file's document a look from now on, if it didn't
    already. `afresh` when it is the host that says so, by storing while people
    type: it has the document open, and isn't to be asked for it until it has
    been silent for a while. Nothing for a file with no document."""
    since = now()
    await session.execute(
        change(FileDocument)
        .where(col(FileDocument.entry_id) == entry)
        .values(owed_since=since if afresh else func.coalesce(col(FileDocument.owed_since), since))
        .execution_options(synchronize_session=False)
    )


async def settle(session: AsyncSession, entry: UUID) -> None:
    """The host owes the document nothing: it has just stored what it says with
    nobody typing and nothing waiting, and the caller makes that what the file
    says."""
    await session.execute(
        change(FileDocument)
        .where(col(FileDocument.entry_id) == entry, col(FileDocument.owed_since).is_not(None))
        .values(owed_since=None)
        .execution_options(synchronize_session=False)
    )


async def list_waiting(session: AsyncSession, older_than: timedelta) -> list[WaitingDocument]:
    """The documents that the host has owed a look for so long, which it must
    have missed being told of, or was told and failed: those with something
    waiting (what browsers brought, a write), and those that are owed
    (`owe`). The one that has waited longest first. Not those of deleted
    files: nothing they say is a version until an undelete, which says that it
    is owed."""
    before = now() - older_than
    with_rows = await session.exec(
        select(DocumentUpdate.entry_id, DocumentUpdate.name, func.min(col(DocumentUpdate.created)))
        .join(Head, col(Head.entry_id) == col(DocumentUpdate.entry_id))
        .where(col(Head.deleted).is_(False))
        .group_by(col(DocumentUpdate.entry_id), col(DocumentUpdate.name))
        .having(func.min(col(DocumentUpdate.created)) < before)
    )
    owed = await session.exec(
        select(FileDocument.entry_id, FileDocument.name, FileDocument.owed_since)
        .join(Head, col(Head.entry_id) == col(FileDocument.entry_id))
        .where(col(FileDocument.owed_since) < before, col(Head.deleted).is_(False))
    )
    oldest: dict[tuple[UUID, UUID], datetime] = {}
    for entry, name, since in (*with_rows, *owed):
        assert since is not None
        oldest[entry, name] = min(since, oldest.get((entry, name), since))
    return [
        WaitingDocument(entry=entry, name=name, since=since)
        for (entry, name), since in sorted(oldest.items(), key=lambda one: one[1])
    ]


async def list_of_workspace(session: AsyncSession, workspace: UUID) -> list[tuple[UUID, UUID]]:
    """The workspace's files that have a document, each with its name."""
    rows = await session.exec(
        select(FileDocument.entry_id, FileDocument.name)
        .join(Entry, col(Entry.id) == col(FileDocument.entry_id))
        .where(col(Entry.workspace_id) == workspace)
    )
    return list(rows.all())
