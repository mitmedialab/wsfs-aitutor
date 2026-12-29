"""Whose an id is, and what it was spent on (`find`).

A client mints the id of each thing it sends, and what it sent is read back by
that id from then on: a version of a file, a text, a name or a place that was
refused or kept beside, and a snapshot names any of them. Everybody in a
workspace hears the ids of versions, and can read the ids a snapshot names.
So an id has one owner, and nothing anybody else sends under it is stored or
read back.

WHOSE IT IS: whoever named it first, in any of three ways. They sent a request
under it that was applied (the five logs). They sent one that was refused or
kept beside (the five tables beside the logs). Or they took a snapshot that
names it as a version the workspace didn't have then: the save it names may
arrive after the snapshot, and until it does, nobody else may spend its id.

THIS IS THE ONE ANSWER, and it is read, never written: there is no table of
owners to keep in step with the rows that make somebody one. What is written
(`refusals.record`, `service.adjudicate`) and what is read back
(`refusals.find_kept`) both ask here.

First by this server's clock, which every row is stamped with as it is
written, one request of a workspace at a time.
"""

from __future__ import annotations

from collections.abc import Collection
from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import bindparam, literal, select, union_all
from sqlmodel import col
from sqlmodel.ext.asyncio.session import AsyncSession

from .models import LOGS, REFUSED_LOGS, SnapshotDifference, TransactionRow, WorkspaceSnapshot

NAMED = (
    col(SnapshotDifference.name_version),
    col(SnapshotDifference.parent_version),
    col(SnapshotDifference.deleted_version),
    col(SnapshotDifference.content_version),
)
"""Where a snapshot names a version that the workspace didn't have."""

_ASKED = bindparam("transactions", expanding=True)

_SPENT = union_all(
    *(
        select(
            named.label("transaction"),
            literal(index).label("table"),
            col(table.entry_id).label("entry_id"),
            col(table.user_id).label("user_id"),
            col(table.timestamp).label("timestamp"),
        ).where(named.in_(_ASKED))
        for index, (table, named) in enumerate(
            (
                *((log, col(log.id)) for log in LOGS),
                *((kept, col(kept.transaction)) for kept in REFUSED_LOGS),
            )
        )
    ),
    *(
        select(
            named.label("transaction"),
            literal(len(LOGS) + len(REFUSED_LOGS)).label("table"),
            col(SnapshotDifference.entry_id).label("entry_id"),
            col(WorkspaceSnapshot.user_id).label("user_id"),
            col(WorkspaceSnapshot.timestamp).label("timestamp"),
        )
        .join(WorkspaceSnapshot, col(WorkspaceSnapshot.id) == col(SnapshotDifference.snapshot_id))
        .where(named.in_(_ASKED))
        for named in NAMED
    ),
)
"""`find`'s statement, built once: every request runs it."""


@dataclass(frozen=True)
class Spending:
    """What became of an id that somebody has named before."""

    by: UUID | None
    """Whose it is. Nobody's, when the documents' host made the version."""

    applied: dict[type[TransactionRow], UUID] = field(default_factory=dict)
    """Every log it sits in, and the entry each of them names. Empty for one
    that was only refused, kept beside or named by a snapshot: its owner may
    still have it applied."""


async def find(session: AsyncSession, transactions: Collection[UUID]) -> dict[UUID, Spending]:
    """Each of these ids that somebody has named, with whose it is. One that
    is not in the answer is nobody's yet.

    Across ALL five logs, always, and all that is beside them. Asking only
    about the logs a request would write is the shape that lets a reused id
    through: an id spent on a rename and presented again as a write finds
    nothing in the content log, looks unspent, and applies -- leaving one
    entry with two properties whose tokens are the same UUID.

    One round trip rather than one per table, because the answer has to span
    tables the caller has no other reason to touch.
    """
    if not transactions:
        return {}
    rows = (await session.execute(_SPENT, {"transactions": list(transactions)})).all()
    found: dict[UUID, Spending] = {}
    for row in sorted(rows, key=lambda row: (row.timestamp, row.table)):
        spending = found.setdefault(row.transaction, Spending(by=row.user_id))
        if row.table < len(LOGS):
            spending.applied[LOGS[row.table]] = row.entry_id
    return found


async def is_somebody_else_s(session: AsyncSession, transaction: UUID, user: UUID) -> bool:
    spending = (await find(session, [transaction])).get(transaction)
    return spending is not None and spending.by != user
