"""Keeping `models.Head` in step with the logs.

Called by the choke point (`service.approve`, and `service.create_first` for
a new workspace's first files) and nothing else, with the rows of a
transaction after they are stamped, inside the same database transaction. A
create makes the entry's head; every later transaction overwrites the
properties it wrote, and the entry's mtime.

A change is one UPDATE by primary key, not an ORM load-and-modify: the head
the unit of work judged against was read as a value (`tree.Node`), and the
ORM's identity map does not keep it, so loading it again would be a second
read. Every tree read refreshes what it finds (`populate_existing`), so no
session can see a head older than the database's.

The UPDATE names the workspace as well as the entry and must touch exactly
one row: an entry of another workspace, or one with no head, fails loudly
rather than being written past.
"""

from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import update
from sqlmodel import col
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Kind
from .models import (
    BlobContent,
    ContentRow,
    Deletion,
    Head,
    Name,
    Parent,
    TextContent,
    TransactionRow,
)


def _kind(row: ContentRow) -> str:
    return (Kind.TEXT if isinstance(row, TextContent) else Kind.BINARY).value


def _columns(row: TransactionRow) -> dict[str, object]:
    """The head columns one log row sets."""
    if isinstance(row, Name):
        return {"name": row.name, "name_version": row.id, "name_position": row.position}
    if isinstance(row, Parent):
        return {"parent_entry_id": row.parent_entry_id, "parent_version": row.id}
    if isinstance(row, Deletion):
        return {"deleted": row.deleted, "deleted_version": row.id}
    if isinstance(row, (TextContent, BlobContent)):
        return {
            "content_version": row.id,
            "content_position": row.position,
            "content_kind": _kind(row),
            "content_accepted_at": row.timestamp,
            "content_offset": row.utc_offset,
        }
    raise TypeError(f"no head property for {type(row).__name__}")  # pragma: no cover - LOGS is closed


def _born(workspace_id: UUID, rows: Sequence[TransactionRow]) -> Head:
    """A create's rows, which name every property, as a head."""
    first = rows[0]
    by_log = {type(row): row for row in rows}
    name, parent, deletion = by_log[Name], by_log[Parent], by_log[Deletion]
    assert isinstance(name, Name) and isinstance(parent, Parent) and isinstance(deletion, Deletion)
    head = Head(
        entry_id=first.entry_id,
        workspace_id=workspace_id,
        name=name.name,
        name_version=name.id,
        name_position=name.position,
        parent_entry_id=parent.parent_entry_id,
        parent_version=parent.id,
        deleted=deletion.deleted,
        deleted_version=deletion.id,
        modified_version=first.id,
        modified_accepted_at=first.timestamp,
        modified_offset=first.utc_offset,
    )
    for row in rows:
        if isinstance(row, (TextContent, BlobContent)):
            for column, value in _columns(row).items():
                setattr(head, column, value)
    return head


def _is_create(rows: Sequence[TransactionRow]) -> bool:
    logs = {type(row) for row in rows}
    return {Name, Parent, Deletion} <= logs


async def begin(
    session: AsyncSession, workspace_id: UUID, creates: Sequence[Sequence[TransactionRow]]
) -> None:
    """The heads of many creates at once, each a stamped transaction's rows,
    which must already be flushed: the rows `advance` would insert."""
    session.add_all(_born(workspace_id, rows) for rows in creates)
    await session.flush()


async def advance(
    session: AsyncSession, workspace_id: UUID, rows: Sequence[TransactionRow]
) -> None:
    """Move one entry's head to what `rows` -- one stamped transaction --
    say: a create's head is one INSERT, any other change one UPDATE. The rows
    themselves must already be flushed."""
    first = rows[0]
    if _is_create(rows):
        session.add(_born(workspace_id, rows))
        await session.flush()
        return
    changes: dict[str, object] = {
        "modified_version": first.id,
        "modified_accepted_at": first.timestamp,
        "modified_offset": first.utc_offset,
    }
    for row in rows:
        changes.update(_columns(row))
    result = await session.exec(  # type: ignore[call-overload]
        update(Head)
        .where(col(Head.entry_id) == first.entry_id, col(Head.workspace_id) == workspace_id)
        .values(**changes)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        raise LookupError(f"entry {first.entry_id} has no head in workspace {workspace_id}")
