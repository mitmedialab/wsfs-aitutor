"""Whose bytes are whose (`is_blob_referenced`, `are_somebody_elses`).

The blob store is one for the deployment, and bytes are named by their hash,
which is no secret. So what scopes bytes to a workspace is asked here, of the
rows that name them, and of nothing else.

THIS IS THE ONE ANSWER, asked at every door. Where a row that names bytes is
KEPT (`refusals.record`): a request that is refused is kept whatever it names,
and one that names bytes which are another workspace's alone is kept as
`BYTES_NEVER_STORED`, whatever else it was refused for and whether or not
anything judged it. And where bytes are SERVED: by their hash (`fetch_blob`),
by the id or the row of what was kept (`read_content`), to the tutor
(`screen.load_owned_picture`), and before a write may name them (`judge`).
A row that says `BYTES_NEVER_STORED` makes no bytes its workspace's.
"""

from __future__ import annotations

from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Refusal
from .models import BlobContent, Entry, LooseBlob, RefusedBlob


async def is_blob_referenced(session: AsyncSession, workspace_id: UUID, digest: str) -> bool:
    """Whether any write in this workspace points at these bytes, or they were
    sent to it.

    The blob store is shared across the deployment, so this -- not the store
    -- is what scopes a read to a workspace. `hash` is indexed, and the join
    to entries is what makes the answer this workspace's rather than anyone's.
    """
    referencing_query = (
        select(BlobContent)
        .join(Entry, col(Entry.id) == col(BlobContent.entry_id))
        .where(
            col(Entry.workspace_id) == workspace_id, col(BlobContent.hash) == digest
        )
    )
    if (await session.exec(referencing_query)).first() is not None:
        return True

    # A write that was REFUSED names these bytes too, and they may be the only
    # copy of what somebody uploaded. Not one kept as naming bytes that were
    # never this workspace's: that is every refused write of bytes it neither
    # held nor was sent, whatever else it was refused for (`refusals.record`).
    refused_query = select(RefusedBlob).where(
        col(RefusedBlob.workspace_id) == workspace_id,
        col(RefusedBlob.hash) == digest,
        col(RefusedBlob.reason) != Refusal.BYTES_NEVER_STORED,
    )
    if (await session.exec(refused_query)).first() is not None:
        return True

    # Bytes the workspace keeps without a file: a whiteboard's pictures, the
    # tutor's figures. And every file it was sent. See `LooseBlob`.
    loose_query = select(LooseBlob).where(
        col(LooseBlob.workspace_id) == workspace_id, col(LooseBlob.hash) == digest
    )
    return (await session.exec(loose_query)).first() is not None


async def are_somebody_elses(session: AsyncSession, workspace_id: UUID, digest: str) -> bool:
    """Whether these bytes are in somebody else's workspace, and this one
    neither has them nor was sent them.

    Bytes nobody has are nobody else's, and are not looked at here: uploaded
    before uploads were recorded (`main.store`), or never, which is
    `service`'s to refuse."""
    if await is_blob_referenced(session, workspace_id, digest):
        return False
    for table in (BlobContent, RefusedBlob, LooseBlob):
        if (await session.exec(select(table.id).where(col(table.hash) == digest).limit(1))).first() is not None:
            return True
    return False
