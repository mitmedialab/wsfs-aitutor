"""Which stored write a content token names (`resolve_content`).

A token is the id of a write's transaction, and the write may have been taken
or refused: both are answered here, for the routes that read a file's content.
"""

from __future__ import annotations


from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlmodel import col, select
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

    OF WHOEVER SPENT THE ID FIRST. Somebody else who presents it afterwards is
    refused (`service._is_somebody_else_s`), and what they sent is kept as
    every refusal is, under the same id. That must not be what the id reads
    back as: a snapshot of the first names it.
    """
    for table in REFUSED_CONTENT:
        rows = (
            await session.exec(
                select(table)
                .where(
                    col(table.workspace_id) == workspace_id,
                    col(table.transaction) == content_id,
                    col(table.entry_id) == entry_id,
                )
                .order_by(col(table.timestamp), col(table.id))
            )
        ).all()
        if rows:
            return [row for row in rows if row.user_id == rows[0].user_id][-1]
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
