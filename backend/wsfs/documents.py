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

Everything here that writes is asked in a transaction that holds the
workspace's lock (`stream.Positions`).
"""

from __future__ import annotations

import re
from base64 import b64encode
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import timedelta
from uuid import UUID

from sqlalchemy import update as change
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
    """A document with updates that the host has not said it has."""

    entry: UUID
    name: UUID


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


async def find_oldest_write(session: AsyncSession, entry: UUID) -> UUID | None:
    """The version before the oldest write that the document has yet to be
    given: the newest that the document as it is stored includes. None when no
    write waits."""
    rows = await session.exec(
        select(DocumentUpdate.base)
        .where(col(DocumentUpdate.entry_id) == entry, col(DocumentUpdate.kind) == Waiting.WRITE)
        .order_by(col(DocumentUpdate.id))
        .limit(1)
    )
    return rows.first()


async def read(session: AsyncSession, text: Text, entry: UUID, name: UUID) -> StoredDocument | None:
    """The file's document `name` as it is stored. None when it has no such one:
    it may have got another since the name was read.

    Raises `text.DamagedText` for one that is still the text it began with, when
    that can't be read."""
    # Before the state: loading takes no lock, and what is stored in between lets
    # go of updates that only its own state has.
    updates = await list_updates(session, entry, name, after=0)
    row = (
        await session.exec(
            select(FileDocument.state, FileDocument.revision).where(
                col(FileDocument.entry_id) == entry, col(FileDocument.name) == name
            )
        )
    ).first()
    if row is None:
        return None
    state, revision = row
    return StoredDocument(
        state=None if state is None else b64encode(state).decode(),
        seed=await read_seed(session, text, entry, name) if state is None else None,
        revision=revision,
        updates=updates,
    )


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


async def list_updates(session: AsyncSession, entry: UUID, name: UUID, *, after: int) -> list[HandedIn]:
    """What waits that the host has not said it has, oldest first: every write,
    and what browsers brought after `after`."""
    rows = await session.exec(
        select(DocumentUpdate)
        .where(
            col(DocumentUpdate.entry_id) == entry,
            col(DocumentUpdate.name) == name,
            (col(DocumentUpdate.id) > after) | (col(DocumentUpdate.kind) == Waiting.WRITE),
        )
        .order_by(col(DocumentUpdate.id))
    )
    return [
        HandedIn(
            id=row.id,
            kind=row.kind,
            update=None if row.update is None else b64encode(row.update).decode(),
            base=row.base,
            after=row.after,
            user=row.user_id,
        )
        for row in rows
        if row.id is not None
    ]


async def store(
    session: AsyncSession, entry: UUID, *, state: bytes, revision: int, absorbed: int | None, wrote: int | None = None
) -> bool:
    """Store what the host says the document is now, and let go of what that
    has: the updates up to `absorbed`, and the one write `wrote`. `absorbed` is
    how far the host has come with what browsers brought and lets no write go,
    whatever its id: a write is in the state only once the host says so by
    name. Nothing of it when something newer is stored, which may not have
    them. Answers whether it was stored."""
    changed = await session.execute(
        change(FileDocument)
        .where(col(FileDocument.entry_id) == entry, col(FileDocument.revision) < revision)
        .values(state=state, revision=revision)
        .returning(col(FileDocument.entry_id))
        .execution_options(synchronize_session=False)
    )
    if changed.first() is None:
        return False
    if absorbed is not None:
        await session.exec(
            delete(DocumentUpdate).where(
                col(DocumentUpdate.entry_id) == entry,
                col(DocumentUpdate.id) <= absorbed,
                col(DocumentUpdate.kind) == Waiting.UPDATE,
            )
        )
    if wrote is not None:
        await session.exec(
            delete(DocumentUpdate).where(
                col(DocumentUpdate.entry_id) == entry,
                col(DocumentUpdate.id) == wrote,
                col(DocumentUpdate.kind) == Waiting.WRITE,
            )
        )
    return True


async def list_waiting(session: AsyncSession, older_than: timedelta) -> Sequence[WaitingDocument]:
    """The documents with anything that has waited so long, which the host must
    have missed: what browsers brought, or a write alone (the host puts down a
    document nobody has open though a write of it could not be merged, and
    counts on this to load it again). Not those of deleted files: an undelete asks for them."""
    rows = await session.exec(
        select(DocumentUpdate.entry_id, DocumentUpdate.name)
        .join(Head, col(Head.entry_id) == col(DocumentUpdate.entry_id))
        .where(col(DocumentUpdate.created) < now() - older_than, col(Head.deleted).is_(False))
        .distinct()
    )
    return [WaitingDocument(entry=entry, name=name) for entry, name in rows]


async def list_of_workspace(session: AsyncSession, workspace: UUID) -> list[tuple[UUID, UUID]]:
    """The workspace's files that have a document, each with its name."""
    rows = await session.exec(
        select(FileDocument.entry_id, FileDocument.name)
        .join(Entry, col(Entry.id) == col(FileDocument.entry_id))
        .where(col(Entry.workspace_id) == workspace)
    )
    return list(rows.all())
