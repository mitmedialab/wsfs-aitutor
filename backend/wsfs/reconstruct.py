"""What a client was looking at, rebuilt from the transactions it named.

A client snapshots by writing down tokens: for each entry, the transactions
that gave it its name, its place, its liveness and its content at that moment.
Handing those back here returns what each of them said, so the same filesystem
can be assembled somewhere else -- another machine, an assistant, a session
weeks later reading back what somebody had on screen when they asked a
question.

WHETHER A TRANSACTION WAS ACCEPTED IS NOT THE QUESTION. A client shows its own
queued work immediately, so a snapshot routinely names transactions the server
has not ruled on and sometimes ones it went on to refuse. Those still described
the screen. So every token is looked for in the applied logs and, failing that,
in the refused ones, and the answer does not say which it came from.

What the answer DOES say is when a token cannot be found at all, in this
workspace and of that entry. That is not the same as an entry with no name: it
is work that has not reached this server, on its way, sitting in an outbox or
gone with the tab that held it. A snapshot may name such a one (`records`). `unresolved_versions` names
those, so a caller rebuilding a tree can tell a hole from a fact.

The route is a wrapper over `reconstruct_filesystem`. Everything is here so that
anything else wanting a filesystem as of a snapshot -- and there will be more
of them -- calls a function rather than an endpoint.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Sequence
from uuid import UUID

from sqlmodel import col, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession

from . import refusals
from .contract import BinaryBody, Body, ReconstructedEntry, TextBody, Versions
from .models import (
    BlobContent,
    Deletion,
    Entry,
    Name,
    Parent,
    RefusedBlob,
    RefusedDeletion,
    RefusedName,
    RefusedParent,
    RefusedText,
    TextContent,
)
from .text import Text

NAME, PARENT, DELETION, CONTENT = (
    "name_version",
    "parent_version",
    "deleted_version",
    "content_version",
)


@dataclass(frozen=True)
class _PropertyRows:
    """One property's rows, applied and refused, by the token naming them."""

    applied_rows: dict[UUID, Any]
    refused_rows: dict[UUID, Any]

    def at(self, token: UUID | None, entry: UUID) -> Any | None:
        """Applied first.

        A token can be in both only if a client spent one id twice and the
        second attempt landed -- and what the filesystem HOLDS is the one that
        landed, so that is the one a reconstruction shows.

        ONLY A ROW OF THE ENTRY ASKED ABOUT. A snapshot may name any id at all
        (`records.differences_in`), and another file's version is nothing that
        this one ever said.
        """
        if token is None:
            return None
        row = self.applied_rows.get(token) or self.refused_rows.get(token)
        return row if row is not None and row.entry_id == entry else None


async def _find_applied_rows(
    session: AsyncSession,
    log: Any,
    workspace_id: UUID,
    tokens: set[UUID],
) -> dict[UUID, Any]:
    """Scoped by joining the entry, which is where an applied row's workspace
    lives -- a log row carries no workspace of its own because the entry it
    names cannot move between them."""
    if not tokens:
        return {}
    rows = await session.exec(
        select(log)
        .join(Entry, col(Entry.id) == col(log.entry_id))
        .where(col(Entry.workspace_id) == workspace_id, col(log.id).in_(tokens))
    )
    return {row.id: row for row in rows}


async def _find_refused_rows(
    session: AsyncSession, table: Any, workspace_id: UUID, tokens: set[UUID]
) -> dict[UUID, Any]:
    """Scoped by the row's own column, because a refused create left no entry
    to reach one through.

    Newest per transaction. A request re-sent after a dropped connection is
    refused again and leaves a second row; the later one is what the client
    was holding when it stopped trying.
    """
    if not tokens:
        return {}
    rows = await session.exec(
        select(table)
        .where(
            col(table.workspace_id) == workspace_id,
            col(table.transaction).in_(tokens),
        )
        .order_by(col(table.transaction), desc(col(table.timestamp)))
    )
    newest: dict[UUID, Any] = {}
    for row in rows:
        newest.setdefault(row.transaction, row)
    return newest


def _tokens(versions: Iterable[Versions], field: str) -> set[UUID]:
    candidates = (getattr(entry, field) for entry in versions)
    return {token for token in candidates if token is not None}


async def _content(
    session: AsyncSession,
    text: Text,
    row: Any,
) -> Body:
    """A body, however the row keeping it happens to store one.

    Applied text folds the entry's delta chain up to its position; refused
    text walks its own chain of bases back to something the applied history
    can answer. Binary is a pointer either way -- the bytes are the blob
    store's, and a caller fetches them with the hash.
    """
    if isinstance(row, TextContent):
        return TextBody(content=await text.read_committed(session, row.entry_id, row.position))
    if isinstance(row, RefusedText):
        return TextBody(content=await refusals.text_of(session, text, row))
    return BinaryBody(hash=row.hash, size=row.size, mime=row.mime)


async def reconstruct_filesystem(
    session: AsyncSession,
    text: Text,
    workspace_id: UUID,
    versions: Sequence[Versions],
) -> list[ReconstructedEntry]:
    """The filesystem those tokens describe, one answer per entry asked about.

    Rows are gathered a property at a time rather than an entry at a time, so
    a snapshot of five hundred files costs a fixed handful of queries instead
    of two thousand. Content is the exception: folding a delta chain is per
    file, and there is no batching that away.
    """
    names = _PropertyRows(
        applied_rows=await _find_applied_rows(session, Name, workspace_id, _tokens(versions, NAME)),
        refused_rows=await _find_refused_rows(
            session, RefusedName, workspace_id, _tokens(versions, NAME)
        ),
    )
    parents = _PropertyRows(
        applied_rows=await _find_applied_rows(
            session, Parent, workspace_id, _tokens(versions, PARENT)
        ),
        refused_rows=await _find_refused_rows(
            session, RefusedParent, workspace_id, _tokens(versions, PARENT)
        ),
    )
    deletions = _PropertyRows(
        applied_rows=await _find_applied_rows(
            session, Deletion, workspace_id, _tokens(versions, DELETION)
        ),
        refused_rows=await _find_refused_rows(
            session, RefusedDeletion, workspace_id, _tokens(versions, DELETION)
        ),
    )

    unfound = _tokens(versions, CONTENT)
    applied_rows: dict[UUID, Any] = {}
    refused_rows: dict[UUID, Any] = {}
    for find, log, found_rows in (
        (_find_applied_rows, TextContent, applied_rows),
        (_find_applied_rows, BlobContent, applied_rows),
        (_find_refused_rows, RefusedText, refused_rows),
        (_find_refused_rows, RefusedBlob, refused_rows),
    ):
        found_rows |= await find(session, log, workspace_id, unfound)
        unfound = unfound - found_rows.keys()
    contents = _PropertyRows(applied_rows=applied_rows, refused_rows=refused_rows)

    answers: list[ReconstructedEntry] = []
    for entry in versions:
        name = names.at(entry.name_version, entry.id)
        parent = parents.at(entry.parent_version, entry.id)
        deletion = deletions.at(entry.deleted_version, entry.id)
        content = contents.at(entry.content_version, entry.id)

        answers.append(
            ReconstructedEntry(
                id=entry.id,
                name=None if name is None else name.name,
                parent=None if parent is None else parent.parent_entry_id,
                deleted=None if deletion is None else deletion.deleted,
                content=(
                    None
                    if content is None
                    else await _content(session, text, content)
                ),
                unresolved_versions=[
                    field
                    for field, token, row in (
                        (NAME, entry.name_version, name),
                        (PARENT, entry.parent_version, parent),
                        (DELETION, entry.deleted_version, deletion),
                        (CONTENT, entry.content_version, content),
                    )
                    if token is not None and row is None
                ],
            )
        )
    return answers
