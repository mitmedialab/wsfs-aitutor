"""Which stored write a content token names (`resolve_content`).

A token is the id of a write's transaction, and the write may have been taken
or refused: both are answered here, for the routes that read a file's content.
Which of them a token names depends on who asks (`spent.Reader`).
"""

from __future__ import annotations


from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlmodel.ext.asyncio.session import AsyncSession


from . import refusals
from .models import REFUSED_CONTENT, BlobContent, Entry, TextContent
from .service import Workspaces
from .spent import Reader


async def resolve_content(
    workspace_schema: Workspaces,
    session: AsyncSession,
    workspace_id: UUID,
    entry_id: UUID,
    content_id: UUID | None,
    user: UUID | None,
    *,
    beside: bool = False,
) -> Any:
    """The write a content token names to `user`, who is asking.

    A client holds `content_version` in its metadata and fetches with it
    directly -- the token IS the write, so there is nothing to translate.

    THE FILE'S VERSION FIRST: a token that was applied names that version to
    everybody, whoever sent it, and a page reads what the file says by it.
    Failing that, what the asker had kept under it, and nobody else's: a draft
    is read back by its author alone, as the file's history lists it to
    nobody else.

    `beside` ASKS FOR THEIR OWN FIRST (`spent.Reader.reads`), which differs
    in one case: the token was applied for somebody else, and the asker's own
    save under it was kept. Their history and their snapshot mean the save,
    and the file's metadata means the version.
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

    if content_id is not None and (beside or content_row is None):
        content_row = Reader(user=user).reads(
            content_row, await _refused_write(session, workspace_id, entry_id, content_id, user)
        )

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
