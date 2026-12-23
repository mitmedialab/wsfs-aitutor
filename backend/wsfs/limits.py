"""How long one unit of work may hold a workspace, and what a writer that
would wait longer is told.

Every write locks its workspace (`stream.Positions.lock`) and is queued
behind the writes before it in its process (`controller.WorkspaceController`).
Unbounded, one wedged unit of work -- a statement stuck behind something, a
coroutine stalled between statements with the transaction open -- would hold
that workspace for every request after it, for as long as it stayed wedged.

So each wait and each hold has a limit, and a writer that runs into one is
answered 503 with `Retry-After` (`WorkspaceBusy`, mapped in `main.py`), which
the client's transport already retries (`frontend/src/lib/wsfs/transport.ts`,
`TRANSIENT`). Nothing is lost by it: a refused unit of work rolled back, and
the client resends the same transactions, which are recognized by id if an
earlier attempt landed after all.

| limit | bounds | enforced by |
|---|---|---|
| `QUEUE_WAIT_SECONDS` | waiting behind this process's own writes to the workspace | asyncio, in `WorkspaceController.submit` |
| `LOCK_TIMEOUT` | waiting for the workspace's row, held by another process or a script | Postgres `lock_timeout` |
| `STATEMENT_TIMEOUT` | any one statement while the workspace is held | Postgres `statement_timeout` |
| `IDLE_TIMEOUT` | the transaction sitting open between statements while held | Postgres `idle_in_transaction_session_timeout` |

There is deliberately NO limit on the whole unit of work. An Initialize may
carry up to `contract.MOST_TRANSACTIONS_PER_INITIALIZE` queued changes, and
one that legitimately needs longer than any total cap would be refused on
every retry -- an outbox that can never land. Each statement and each pause
is bounded instead, which is what a wedge looks like.

The Postgres limits are set with `set_config(..., true)`: local to the
transaction, so they end with it and never leak to the next user of the
pooled connection, and nothing outside a unit of work (a long read, a
migration) is bounded by them.
"""

from __future__ import annotations

from sqlalchemy import func
from sqlalchemy.exc import DBAPIError
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

QUEUE_WAIT_SECONDS = 10.0
"""Longest a write waits for the writes ahead of it, in this process, on the
same workspace. A save takes milliseconds; ten seconds of queue is a workspace
that is stuck or swamped, and the writer is better off told so and retrying."""

LOCK_TIMEOUT = "5s"
"""Longest a unit of work waits for the workspace's row lock. With one process
the in-process queue means it is almost never waited on at all; this bounds
the wait behind a second process, a deploy's overlap or a script."""

STATEMENT_TIMEOUT = "30s"
"""Longest any one statement runs while the workspace is held. The slowest
legitimate statements on the write path (a snapshot of a large tree, a
heads upsert) take milliseconds; thirty seconds is a statement that is stuck."""

IDLE_TIMEOUT = "15s"
"""Longest the transaction may sit open between statements while holding the
workspace. Postgres ends the whole connection when it trips, which releases
the lock at once; the stalled coroutine then fails on its next statement."""

RETRY_AFTER_SECONDS = 2
"""What a writer turned away is told to wait before trying again."""

BUSY_SQLSTATES = frozenset(
    {
        "55P03",  # lock_not_available: lock_timeout
        "57014",  # query_canceled: statement_timeout
        "25P03",  # idle_in_transaction_session_timeout
    }
)


class WorkspaceBusy(Exception):
    """The workspace could not be written within the limits above. Answered
    503 with `Retry-After`: nothing was applied, and trying again is right."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


async def bound_the_hold(session: AsyncSession) -> None:
    """Set this transaction's limits. Run first, before the lock: the lock's
    own wait is the first thing bounded. Reads nothing, so the lock is still
    the first statement whose snapshot judges a write (`stream.Positions`)."""
    _ = await session.exec(
        select(
            func.set_config("lock_timeout", LOCK_TIMEOUT, True),
            func.set_config("statement_timeout", STATEMENT_TIMEOUT, True),
            func.set_config("idle_in_transaction_session_timeout", IDLE_TIMEOUT, True),
        )
    )


def busy_from(error: BaseException) -> WorkspaceBusy | None:
    """The `WorkspaceBusy` a database error amounts to, if it was one of the
    limits above tripping; None for anything else, which stays an error."""
    if not isinstance(error, DBAPIError):
        return None
    sqlstate = _sqlstate(error.orig)
    if sqlstate in BUSY_SQLSTATES:
        return WorkspaceBusy(f"the workspace is busy ({sqlstate})")
    if error.connection_invalidated or _connection_went_away(error.orig):
        # Postgres ends the connection when `IDLE_TIMEOUT` trips, and asyncpg
        # reports only that it is gone. Whatever closed it, the unit of work
        # did not commit, or committed and will be recognized by id when the
        # client sends it again: trying again is right either way.
        return WorkspaceBusy("the workspace's connection was closed mid-write")
    return None


def _sqlstate(orig: BaseException | None) -> str | None:
    """asyncpg's error code, through SQLAlchemy's adaptation of it."""
    for candidate in (orig, getattr(orig, "__cause__", None)):
        code = getattr(candidate, "sqlstate", None)
        if isinstance(code, str):
            return code
    return None


def _connection_went_away(orig: BaseException | None) -> bool:
    from asyncpg.exceptions import ConnectionDoesNotExistError, InterfaceError

    for candidate in (orig, getattr(orig, "__cause__", None)):
        if isinstance(candidate, ConnectionDoesNotExistError):
            return True
        if isinstance(candidate, InterfaceError) and "connection is closed" in str(candidate):
            return True
    return False
