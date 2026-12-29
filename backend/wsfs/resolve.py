"""Which stored write a content token names (`resolve_content`).

A token is the id of a write's transaction, and the write may have been taken
or refused: both are answered here, for the routes that read a file's content.
What was refused is read back only to whoever sent it (`spent`).
"""

from __future__ import annotations


from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlmodel.ext.asyncio.session import AsyncSession


from . import refusals
from .models import REFUSED_CONTENT, BlobContent, Entry, TextContent
from .service import Workspaces


async def resolve_content(
    workspace_schema: Workspaces,
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    content_id: UUID | None,
    user: UUID | None,
    *,
    kept: UUID | None = None,
) -> Any:
    """The write a content token names to `user`, who is asking.

    A client holds `content_version` in its metadata and fetches with it
    directly -- the token IS the write, so there is nothing to translate.

    THE FILE'S VERSION FIRST: a token that was applied names that version to
    everybody, whoever sent it, and a page reads what the file says by it.
    Failing that, what the asker had kept under it, and nobody else's: a draft
    is read back by its author alone, as the file's history lists it to
    nobody else.

    `kept` NAMES A ROW OF THEIR OWN instead, as their history lists it
    (`contract.Version.kept`): a token that was applied for somebody else may
    have the asker's save kept under it too, and the file's metadata means the
    version where their history means the save.
    """
    if kept is not None:
        return await _kept_row(session, workspace_id, entry_id, kept, user)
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

    if content_id is not None and content_row is None:
        content_row = await _refused_write(session, workspace_id, entry_id, content_id, user)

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


async def _kept_row(session: AsyncSession, workspace_id: UUID, entry_id: UUID, kept: UUID, user: UUID | None) -> Any:
    """The row of that name, if it is this file's and the asker's own. 404 for
    anybody else's, as for one that isn't there."""
    for table in REFUSED_CONTENT:
        row = await session.get(table, kept)
        if row is not None and (row.workspace_id, row.entry_id, row.user_id) == (workspace_id, entry_id, user):
            return row
    raise HTTPException(404, "entry has no such content")


async def _refused_write(
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    content_id: UUID,
    user: UUID | None,
) -> Any | None:
    """A write of `user`'s that this server declined, asked for by the
    transaction that sent it.

    Answered at the same address as an accepted one, because a client holding
    a transaction id should not have to know which way the answer went to ask
    what it said -- and the reason it is asking is usually that it does not.

    The first they had kept under the id (`refusals.find_kept`).
    """
    for table in REFUSED_CONTENT:
        kept = await refusals.find_kept(session, table, workspace_id, [content_id], user)
        if (content_id, entry_id) in kept:
            return kept[content_id, entry_id]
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
