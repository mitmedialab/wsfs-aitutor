# pyright: reportUnusedFunction=false
"""The router a host mounts, and the units of work behind it.

Every WRITE -- transactional requests and Initialize alike -- flows through the
workspace's controller: serialized per workspace, fanned out after commit.
READS (Content, blobs) bypass it; MVCC handles them.

Nothing here decides anything that belongs to the host. It is handed a
database, a blob store, and a dependency that says which user may reach a
workspace -- and it makes no other assumption about either.

TOPOLOGY INVARIANT: exactly one process serves a workspace's writes and
streams, and nothing enforces it (ARCHITECTURE.md invariant 11).
"""

from __future__ import annotations


from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlmodel import col, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession


from .models import REFUSED_CONTENT, BlobContent, Entry, TextContent
from .service import Workspaces


async def resolve_content(
    workspace_schema: Workspaces,
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    content_id: UUID | None,
) -> Any:
    """The write a content token names.

    A client holds `content_version` in its metadata and fetches with it
    directly -- the token IS the write, so there is nothing to translate.
    """
    entry = await session.get(Entry, entry_id)
    in_workspace = entry is not None and entry.workspace_id == workspace_id

    content_row = None
    if in_workspace:
        content_row = (
            await _newest_write(workspace_schema, session, workspace_id, entry_id)
            if content_id is None
            else await _find_write(session, content_id)
        )
        if content_row is not None and content_row.entry_id != entry_id:
            content_row = None

    if content_row is None and content_id is not None:
        content_row = await _refused_write(session, workspace_id, entry_id, content_id)

    if content_row is None:
        raise HTTPException(
            404, "no such entry" if not in_workspace else "entry has no such content"
        )
    return content_row


async def _find_write(
    session: AsyncSession, content_id: UUID
) -> TextContent | BlobContent | None:
    return await session.get(TextContent, content_id) or await session.get(
        BlobContent, content_id
    )


async def _refused_write(
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    content_id: UUID,
) -> Any | None:
    """A write this server declined, asked for by the transaction that sent it.

    Answered at the same address as an accepted one, because a client holding
    a transaction id should not have to know which way the answer went to ask
    what it said -- and the reason it is asking is usually that it does not.

    Newest of its transaction, which matters only for a request re-sent after
    a dropped connection: refused twice, two rows, and the one this client was
    holding when it gave up is the later.
    """
    for table in REFUSED_CONTENT:
        row = (
            await session.exec(
                select(table)
                .where(
                    col(table.workspace_id) == workspace_id,
                    col(table.transaction) == content_id,
                    col(table.entry_id) == entry_id,
                )
                .order_by(desc(col(table.timestamp)))
            )
        ).first()
        if row is not None:
            return row
    return None


async def _newest_write(
    workspace_schema: Workspaces,
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
) -> TextContent | BlobContent | None:
    node = await workspace_schema.tree.node(session, workspace_id, entry_id)
    if node is None or node.content is None:
        return None
    return await _find_write(session, node.content.version)
