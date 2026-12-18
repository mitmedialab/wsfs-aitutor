"""Find-or-make steps that two requests at once may race: locks held for one
transaction, and what to say when a write loses the race anyway."""

from sqlalchemy.exc import IntegrityError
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


def find_violated_constraint(error: IntegrityError) -> str | None:
    """The name of the constraint or unique index a write broke, as Postgres
    gives it (`course_activities_course_id_name_key`); None if it gave none.

    For a write whose check passed but which lost a race to another that
    took the same value first: the caller answers as its check would have."""
    cause = getattr(error.orig, "__cause__", None)
    name = getattr(cause, "constraint_name", None)
    return name if isinstance(name, str) else None
