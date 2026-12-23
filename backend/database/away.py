"""Telling a database that cannot be asked just now from a request that is wrong.

Postgres restarts, on every upgrade and after a crash, and for those seconds
it refuses connections and ends the ones it had. Nothing is wrong with what
was asked, and asking again is right: such a request is answered 503 with
`Retry-After` (`main.py`), which the client's transport waits out and retries
(`frontend/src/lib/wsfs/transport.ts`, `TRANSIENT`). A 500 it would not.
"""

from __future__ import annotations

from asyncpg.exceptions import ConnectionDoesNotExistError, InterfaceError, InternalClientError
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeout

AWAY_SQLSTATE_CLASSES = (
    "08",  # connection exception
    "53",  # insufficient resources: too many connections, no memory, a full disk
)
AWAY_SQLSTATES = frozenset(
    {
        "57P01",  # admin_shutdown: it is stopping, and ended this connection
        "57P02",  # crash_shutdown
        "57P03",  # cannot_connect_now: it is starting up
    }
)


HEARD_GOODBYE = "another operation (2) is in progress"
"""What asyncpg says when it is asked for something in the moment between
Postgres's parting error and the socket closing: 2 is its state for reading
an error out. About 1 request in 250 met it in a restart under load."""


class DatabaseAway(Exception):
    """No connection to the database could be made (`Database.connect`)."""


def is_away(error: BaseException) -> bool:
    """Whether an error means the database could not be asked, or stopped
    answering: refused, starting, stopping, out of connections or of room, or
    gone in the middle. What was asked did not commit, or committed and is
    recognized when it is sent again.

    A connection `limits.IDLE_TIMEOUT` ended counts too: asyncpg reports only
    that it is gone."""
    if isinstance(error, (DatabaseAway, PoolTimeout)):
        return True
    if isinstance(error, DBAPIError):
        return error.connection_invalidated or is_away_from_driver(error.orig)
    if isinstance(error, InternalClientError):  # SQLAlchemy passes this one on as it is
        return is_away_from_driver(error)
    return False


def is_away_from_driver(error: BaseException | None) -> bool:
    """`is_away`, for what asyncpg raised, or SQLAlchemy's adaptation of it."""
    for candidate in (error, getattr(error, "__cause__", None)):
        if isinstance(candidate, (OSError, ConnectionDoesNotExistError)):  # TimeoutError is an OSError
            return True
        if isinstance(candidate, InterfaceError) and "connection is closed" in str(candidate):
            return True
        if isinstance(candidate, InternalClientError) and HEARD_GOODBYE in str(candidate):
            return True
        code = sqlstate_of(candidate)
        if code is not None and (code in AWAY_SQLSTATES or code.startswith(AWAY_SQLSTATE_CLASSES)):
            return True
    return False


def sqlstate_of(error: BaseException | None) -> str | None:
    """Postgres's error code, through SQLAlchemy's adaptation of it."""
    for candidate in (error, getattr(error, "__cause__", None)):
        code = getattr(candidate, "sqlstate", None)
        if isinstance(code, str):
            return code
    return None
