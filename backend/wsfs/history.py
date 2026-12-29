"""What one file has said, newest first.

THE QUESTION THIS ANSWERS is the one a user asks when work seems to have gone:
what did this file hold before, and can I have it back. Answering it needs
three things that live apart, because they are three different facts:

  - what the workspace ACCEPTED, in the content logs;
  - what this user ASKED and was declined, in the refusal store;
  - what this user KEPT because it had reached nobody, which shares that table
    and means the opposite thing.

ONLY THIS USER'S REFUSALS AND DRAFTS. A draft is work that reached nobody --
by definition the author is the only person who has ever seen it -- so listing
somebody else's would publish typing they never shared. Accepted versions are
everyone's, because accepting one is what sharing means.

The fourth source is the client's own outbox, and it is not here: the server
has never heard of it. The client merges that half in front of this one, which
is also why a user with no network still has a history to read.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, cast
from uuid import UUID

from sqlalchemy import ColumnElement, exists, tuple_
from sqlalchemy.orm import aliased
from sqlmodel import col, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Kind, Occurrence, Refusal, Standing, Version
from .minted import minted_at
from .models import CONTENT, REFUSED_CONTENT, ContentPayload, ContentRow, Entry, RefusedText, TextContent
from .watch import People


def _build_occurrence(transaction: UUID, offset: int | None, accepted_at: datetime | None):
    return Occurrence(
        minted_at=minted_at(transaction), offset=offset, accepted_at=accepted_at
    )


def _standing(reason: str) -> Standing:
    """A draft and a refusal share a table and mean opposite things. A save
    kept beside the file (`Refusal.NOT_SEEN`) is a draft too: nobody declined
    it, and it is not what the file says.

    One is the system declining; the other is a client asking to keep work it
    could not share. Telling a user the second was "refused" would report
    their own caution as a failure.
    """
    return Standing.DRAFT if reason in (Refusal.NOT_SHARED, Refusal.NOT_SEEN) else Standing.REFUSED


async def _list_applied_versions(
    session: AsyncSession,
    entry_id: UUID,
    before: datetime | None,
    limit: int,
    people: People | None,
) -> list[Version]:
    """The logs are keyed by entry, not by workspace.

    Scoping them is `of_entry`'s job, done once against the entry itself --
    which is where the workspace is recorded -- rather than repeated as a
    column these tables do not have.

    Each names who saved it: every row records its writer (`user_id`), and
    the host says how to show them -- the same way a watched file's history
    does (`watch.SavedVersion`). Without `people`, nobody is named. Nobody is
    named either for a version with no writer, which `origin` says is a merge.

    By `position`, which a file's rows are indexed by, and which is the order
    of their `timestamp` too: both are given under the workspace's lock.
    Ordered by `timestamp`, a page of a long file that was last changed weeks
    ago walked everybody's saves since to find it. The two orders differ only
    where the server's clock was set back.
    """
    found_rows: list[tuple[type[ContentRow], ContentRow]] = []
    for log in CONTENT:
        where = [col(log.entry_id) == entry_id]
        if before is not None:
            where.append(col(log.timestamp) < before)
        rows = (
            await session.exec(
                select(log).where(*where).order_by(desc(col(log.position))).limit(limit)
            )
        ).all()
        found_rows.extend((log, row) for row in rows)
    names_by_user = {} if people is None else await people.describe_people(
        session, {row.user_id for _, row in found_rows if row.user_id is not None}
    )
    return [
        Version(
            transaction=row.id,
            at=_build_occurrence(row.id, row.utc_offset, row.timestamp),
            standing=Standing.APPLIED,
            kind=Kind.TEXT if log is TextContent else Kind.BINARY,
            size=_measure(row),
            saved_by=None if row.user_id is None else names_by_user.get(row.user_id),
            origin=row.origin,
        )
        for log, row in found_rows
    ]


async def _mine(
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    user_id: UUID,
    before: datetime | None,
    limit: int,
) -> list[Version]:
    """Each transaction once, as it was answered last: what was refused may be
    asked again, and done then, and that is in the logs.

    DONE FOR THEM, that is. An id that was applied for somebody else is that
    person's version, listed with the rest, and what this reader sent under it
    and had kept is still theirs and still listed: it is in no version. Each
    row says which row keeps it (`Version.kept`), and is read by that.

    THE SAVES KEPT BESIDE THE FILE TOO (`Refusal.NOT_SEEN`), as drafts that say
    why. Two people who type at once each make many, and what they typed is in
    the file with the rest. But while the documents' host is away, or a write
    waits for it, they are all there is of what their author did: minutes of
    work that no version in the file's history shows. Only their author is
    shown them, like everything here.
    """
    versions: list[Version] = []
    for table in REFUSED_CONTENT:
        later = aliased(table)
        where: list[ColumnElement[bool]] = [
            col(table.entry_id) == entry_id,
            col(table.workspace_id) == workspace_id,
            col(table.user_id) == user_id,
            ~exists().where(
                col(later.transaction) == col(table.transaction),
                col(later.entry_id) == entry_id,
                col(later.user_id) == user_id,
                tuple_(col(later.timestamp), col(later.id)) > tuple_(col(table.timestamp), col(table.id)),
            ),
            *(
                ~exists().where(
                    col(log.id) == col(table.transaction), col(log.entry_id) == entry_id, col(log.user_id) == user_id
                )
                for log in CONTENT
            ),
        ]
        if before is not None:
            where.append(col(table.timestamp) < before)
        rows = (
            await session.exec(
                select(table)
                .where(*where)
                .order_by(desc(col(table.timestamp)))
                .limit(limit)
            )
        ).all()
        versions.extend(
            Version(
                transaction=row.transaction,
                at=_build_occurrence(row.transaction, None, row.timestamp),
                standing=_standing(row.reason),
                kind=Kind.TEXT if table is RefusedText else Kind.BINARY,
                size=_measure(row),
                why=None if row.reason == Refusal.NOT_SHARED else row.reason,
                origin=cast(ContentPayload, row).origin,
                kept=row.id,
            )
            for row in rows
        )
    return versions


def _measure(row: Any) -> int:
    """How big the file was, which every content row records directly.

    Not measured from what the row stores: a text row holds a DELTA against
    what came before it, so its stored length is the size of an edit script
    rather than of the file. `size` is the file's, written when the row was.
    """
    return row.size


async def of_entry(
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    user_id: UUID,
    before: datetime | None,
    limit: int,
    people: People | None = None,
) -> tuple[list[Version], bool]:
    """This entry's versions, newest first, and whether there are more, each
    accepted one naming who saved it as `people` shows them.

    ONE MORE THAN ASKED FOR is how `more` is answered: counting the whole
    history to say "yes there are others" would read every row to report one
    boolean. The extra row is dropped before answering.

    `before` rather than an offset, because rows arrive while somebody reads.
    An offset would show one version twice or skip one entirely; a timestamp
    names a place in the order that new rows cannot move.
    """
    entry = await session.get(Entry, entry_id)
    if entry is None or entry.workspace_id != workspace_id:
        """An entry is named by an id a caller can guess, and `authorize`
        answers for the WORKSPACE. Without this, naming another workspace's
        entry would read its history through a door opened for this one."""
        return [], False

    fetch_count = limit + 1
    versions = [
        *await _list_applied_versions(session, entry_id, before, fetch_count, people),
        *await _mine(session, workspace_id, entry_id, user_id, before, fetch_count),
    ]
    versions.sort(key=_ordering, reverse=True)
    return versions[:limit], len(versions) > limit


def _ordering(version: Version) -> datetime:
    """The server's clock, which is the only one every row shares.

    A client's minted time is the more meaningful number to show, and the
    wrong one to sort by: two clients' clocks disagree, and a history that
    interleaved them would put a version before the one it was a change to.
    """
    return version.at.accepted_at or datetime.min
