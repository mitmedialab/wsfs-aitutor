"""Locks held for one transaction, for find-or-make steps."""

from sqlmodel import func, select
from sqlmodel.ext.asyncio.session import AsyncSession


async def one_at_a_time(session: AsyncSession, *named: object) -> None:
    """Wait for, and hold until this transaction ends, the lock on `named`.

    For a find-or-make that two requests at once must not both make: each
    takes the lock, then looks, so the second finds what the first made.
    The lock goes at the transaction's commit or rollback, so what is made
    under it must be committed in that one commit (`pg_advisory_xact_lock`).
    """
    key = ":".join(str(part) for part in named)
    await session.exec(select(func.pg_advisory_xact_lock(func.hashtextextended(key, 0))))
