"""What an id is spent on, and what it reads back as (`find`, `Reader`).

A client mints the id of each thing it sends, and what it sent is read back by
that id from then on: a version of a file, a text, a name or a place that was
refused or kept beside, and a snapshot names any of them. Everybody in a
workspace hears the ids of versions, and can read the ids a snapshot names,
so anybody may send anything under any id. Three rules keep that from costing
anybody their work, or changing what anybody's snapshot says.

ONLY WHAT WAS APPLIED IS EVERYBODY'S. A request that became a row of the five
logs has spent its id for the whole workspace: that row is what the id names,
and a different request under it is answered `ID_TAKEN` (`service.adjudicate`).
`find` says whether an id was applied, where, and by whom, and that is all
this module looks up.

ALL THAT WAS NOT APPLIED IS KEPT BY (ID, SENDER). What was refused or kept
beside is stored under its id and whoever sent it, always, whatever the answer
was and whoever else has used the id (`refusals.record`). Nobody's request
writes or changes a row that is under another person, and nothing anybody
sent is dropped. Naming an id, in a snapshot or anywhere, reserves nothing: an
id has no owner until something is applied under it. There was one once,
whoever named the id first, and it lost work: a save that was applied and
then gone with a restored backup, named meanwhile by a classmate's snapshot,
was the classmate's when its author sent it again, and was kept nowhere.

READING IS FOR SOMEBODY (`Reader`). An id that was not applied reads back
only as what the reader themselves sent under it, so a classmate can neither
change nor supply what somebody's snapshot says.
"""

from __future__ import annotations

from collections.abc import Collection
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from sqlalchemy import bindparam, literal, select, union_all
from sqlmodel import col
from sqlmodel.ext.asyncio.session import AsyncSession

from .models import LOGS, TransactionRow

_ASKED = bindparam("transactions", expanding=True)

_APPLIED = union_all(
    *(
        select(
            col(log.id).label("transaction"),
            literal(index).label("table"),
            col(log.entry_id).label("entry_id"),
            col(log.user_id).label("user_id"),
        ).where(col(log.id).in_(_ASKED))
        for index, log in enumerate(LOGS)
    )
)
"""`find`'s statement, built once: every request runs it."""


@dataclass(frozen=True)
class Spending:
    """What an id was applied as."""

    by: UUID | None
    """Who sent it. Nobody, when the documents' host made the version."""

    applied: dict[type[TransactionRow], UUID] = field(default_factory=dict)
    """Every log it sits in, and the entry each of them names."""


async def find(session: AsyncSession, transactions: Collection[UUID]) -> dict[UUID, Spending]:
    """Each of these ids that was applied, with who sent it. One that is not
    in the answer was applied by nobody, whoever has named it or had something
    kept under it.

    Across ALL five logs, always. Asking only about the logs a request would
    write is the shape that lets a reused id through: an id spent on a rename
    and presented again as a write finds nothing in the content log, looks
    unspent, and applies -- leaving one entry with two properties whose tokens
    are the same UUID.

    One round trip rather than one per table, because the answer has to span
    tables the caller has no other reason to touch.
    """
    if not transactions:
        return {}
    rows = (await session.execute(_APPLIED, {"transactions": list(transactions)})).all()
    found: dict[UUID, Spending] = {}
    for row in rows:
        # One request wrote every row under an id, so they all name one sender.
        found.setdefault(row.transaction, Spending(by=row.user_id)).applied[LOGS[row.table]] = row.entry_id
    return found


@dataclass(frozen=True)
class Reader:
    """Whose reading it is, and of what moment: which row an id reads back as
    depends on both (`reads`)."""

    user: UUID | None = None
    """Whose kept rows are read. Nobody's, for a reading of what the workspace
    holds and nothing beside it."""

    before: int | None = None
    """The stream position a snapshot was recorded at, when it is a snapshot
    being read (`records.PastWorkspace.reader`)."""

    def reads(self, applied: Any | None, kept: Any | None) -> Any | None:
        """Which of two rows an id names to this reader: the one in the log,
        or the oldest this reader had kept under it (`refusals.find_kept`).

        THEIR OWN FIRST: what they sent that was applied, else what they sent
        that was kept. The two say the same where both exist
        (`refusals.says_what_was_kept`). A snapshot names its taker's own
        queued work by ids that everybody can then read, and a classmate who
        has a request applied under one of them must not thereby say what the
        taker saw.

        THEN WHAT ANYBODY HAD APPLIED, IF IT WAS THERE AT THAT MOMENT. A page
        knows of somebody else's version only from this server, so one that a
        snapshot names was applied before the snapshot got here. One applied
        later is not what its taker saw. Nothing is read for it then, and the
        answer says the version isn't here, until the taker's own arrives.

        NEVER WHAT ANOTHER PERSON HAD KEPT. That is `kept` being this reader's
        alone, which whoever calls sees to.
        """
        if applied is not None and self.user is not None and applied.user_id == self.user:
            return applied
        if kept is not None:
            return kept
        if applied is not None and (self.before is None or applied.position <= self.before):
            return applied
        return None
