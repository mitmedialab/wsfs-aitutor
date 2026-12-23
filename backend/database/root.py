"""The app's one `Database` and its instance `db`.

Everything that talks to Postgres goes through `db`: the routes (via
`session_dependency`), wsfs and the tutor (typed against `Database`, handed
`db`), alembic's url (from `database.config`), and the tests' `test_db`
fixture. Nothing connects at import: `connect` runs in the app's lifespan, or
on the first `session()` when `autoconnect` is left on.
"""

from database.away import DatabaseAway, is_away_from_driver
from database.config import Config, ConfigFromEnvironment, config_to_url, PostgresAddOn
import database.models.metadata

from contextlib import asynccontextmanager
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import create_async_engine, AsyncEngine, async_sessionmaker
from sqlmodel import SQLModel, Session, text
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlalchemy import event
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DisconnectionError
from sqlalchemy.pool import NullPool, QueuePool

extensions = ["vector"]
"""Postgres extensions made sure of on the first session."""

POOL_SIZE = 50
"""Connections, opened as they are first needed and then kept: the hard
ceiling. Ask for connection 51 and you wait, then fail.

KEPT, EVERY ONE. Ten were, with forty more opened under load and closed as
soon as each was returned. A class of a hundred typing has some 25 in use at
a time, so most requests paid a handshake and planned their statements anew,
which was much of what they cost: 26 saves a second with ten kept, 45 with
all of them (2026-12).

Postgres takes 100 by default. The rest are for psql, a backup, a migration
and whatever else reaches the same database. An idle one costs Postgres some
5 MB.

WHY NOT NEARER THOSE 100, measured rather than assumed (2026-12): 120
clients reconnecting at once, against a pool of 50 and one of 90. The larger
pool refused fewer Initializes (42 against 67, all retried and served) and
made every save slower to do it -- 1.0 s median instead of 0.64, 2.6 s at p99
instead of 1.5 -- because the limit under that load is this one process's
CPU, not connections: more requests in flight only means each waits longer
for the event loop. Raise this alongside more processes, not instead of them.
"""

CAPACITY = POOL_SIZE
"""What the admission gate is sized below -- see `utils.admission`. It has to
be a number this module states rather than one `connect` keeps to itself,
because a limit nobody outside can read is a limit everybody outside has to
guess.
"""

extension_commands = [
    text(f"CREATE EXTENSION IF NOT EXISTS {extension}") for extension in extensions
]


def _connect_or_say_away(dialect, connection_record, cargs, cparams):  # pyright: ignore[reportMissingParameterType, reportUnusedParameter]
    """Make a connection, or raise `DatabaseAway` where Postgres refuses one.

    Here because nothing else can tell: asyncpg raises a bare `OSError`, which
    anywhere further out could be any file or socket's."""
    try:
        return dialect.connect(*cargs, **cparams)
    except Exception as error:
        if is_away_from_driver(error):
            raise DatabaseAway(f"no connection to the database: {error!r}") from error
        raise


def _discard_if_closed(dbapi_connection, connection_record, connection_proxy) -> None:  # pyright: ignore[reportMissingParameterType, reportUnusedParameter]
    """Have the pool replace a connection Postgres closed while it lay idle,
    so a restart costs no request.

    Asks asyncpg, which heard the socket close, and so costs nothing. The
    usual `pool_pre_ping` asks Postgres, on every checkout: 0.3 to 0.6 ms of
    each, measured, and a request makes several."""
    if dbapi_connection.driver_connection.is_closed():
        raise DisconnectionError("closed while it lay in the pool")


class Database:
    """One Postgres database: its engine, and sessions on it.

    `connect` once (the app's lifespan does), then open sessions with
    `session()`, or have a route given one with `DBSessionDependency`.
    """

    engine: AsyncEngine
    sessionmaker: async_sessionmaker[AsyncSession]
    sessionmaker_no_expire: async_sessionmaker[AsyncSession]

    __connected = False
    __extensions_added = False

    @property
    def sync_engine(self):
        return self.engine.sync_engine

    def connect(
        self,
        config: Config = ConfigFromEnvironment(),
        echo=False,
        addon: PostgresAddOn = "asyncpg",
        expire_on_commit=False,
        pool_size=POOL_SIZE,
        null_pool=False,
    ):
        """Make the engine and session makers. Connections are opened only as
        sessions need them. A second call does nothing.

        `config`: where to connect; by default `DB_*` from the environment,
        as read when `database.config` was imported. `expire_on_commit`:
        whether committing expires what sessions hold (off by default, so
        attributes stay readable after a commit). `null_pool`: open a
        connection per checkout and close it after, as the tests do. A pooled
        engine must have `CAPACITY` of them, or `ValueError`.
        """
        if self.__connected:
            return  # Should raise error? Or log? Currently helpful for testing, where the connection is made in a fixture
        if not null_pool and pool_size != CAPACITY:
            # `CAPACITY` is what the admission gate is sized against. A pool
            # built to a different number would leave that gate quietly wrong,
            # which is worse than refusing to start.
            raise ValueError(
                f"pool of {pool_size} contradicts CAPACITY={CAPACITY}; "
                "change the constants together or the admission gate is mis-sized"
            )
        url = config_to_url(config, addon=addon)
        # Without the password: this lands in the server's log.
        safe_url = make_url(url).render_as_string(hide_password=True)
        print(f"Connecting to database at {safe_url}", null_pool)
        self.engine = (
            # `hide_parameters`: a statement that fails is logged without its
            # values, which are people's emails and what they wrote.
            create_async_engine(url, echo=echo, hide_parameters=True, poolclass=NullPool)
            if null_pool
            # The most recently used first: its statements are planned already.
            else create_async_engine(
                url,
                echo=echo,
                hide_parameters=True,
                pool_size=pool_size,
                max_overflow=0,
                pool_use_lifo=True,
            )
        )

        event.listen(self.engine.sync_engine, "do_connect", _connect_or_say_away)
        event.listen(self.engine.sync_engine, "checkout", _discard_if_closed)

        self.sessionmaker = async_sessionmaker(
            self.engine,
            class_=AsyncSession,
            expire_on_commit=expire_on_commit,
            close_resets_only=False,
        )

        self.sessionmaker_no_expire = (
            self.sessionmaker
            if not expire_on_commit
            else async_sessionmaker(
                self.engine,
                class_=AsyncSession,
                expire_on_commit=False,
                close_resets_only=False,
            )
        )
        self.__connected = True

    async def disconnect(self):
        """Close every pooled connection."""
        await self.engine.dispose()


    @asynccontextmanager
    async def session(
        self, autoconnect=True, *, force_no_expire_on_commit=False
    ) -> AsyncGenerator[AsyncSession, None]:
        """A session, as `async with db.session() as session:`.

        Connects first if need be and `autoconnect`. An exception inside the
        block rolls back; leaving it closes the session, and what was not
        committed is lost. `force_no_expire_on_commit`: keep attributes
        readable after a commit even if `connect` said otherwise.
        """
        if not self.__connected and autoconnect:
            self.connect()
        sessionmaker = (
            self.sessionmaker_no_expire
            if force_no_expire_on_commit
            else self.sessionmaker
        )
        async with sessionmaker() as session:
            try:
                if not self.__extensions_added:
                    for command in extension_commands:
                        await session.exec(command)  # type:ignore
                    await session.commit()
                    self.__extensions_added = True
                yield session
            except Exception:
                await session.rollback()
                raise
            finally:
                await session.close()

    @asynccontextmanager
    async def reading(self) -> AsyncGenerator[AsyncSession, None]:
        """A session for ONE statement that reads, without the transaction
        `session()` puts around it: its BEGIN and ROLLBACK are two of the three
        round trips. Statements that have to agree with each other, or that
        write, need `session()`.
        """
        async with self.session() as session:
            _ = await session.connection(execution_options={"isolation_level": "AUTOCOMMIT"})
            yield session

    async def session_dependency(
        self, autoconnect=True
    ) -> AsyncGenerator[AsyncSession, None]:
        """`session()`, as a FastAPI dependency (`DBSessionDependency`).

        Not decorated as an `asynccontextmanager`, since FastAPI does that
        itself (https://github.com/tiangolo/fastapi/discussions/9054). The
        pool's status is on `/readyz` (`pool_status`), not printed per request.
        """
        async with self.session(autoconnect=autoconnect) as session:
            yield session

    def pool_status(self) -> str | None:
        """The pool, in one line; None before `connect`."""
        if not hasattr(self, "engine"):
            return None
        pool = self.engine.pool
        if not isinstance(pool, QueuePool):
            return pool.status()
        in_use = pool.checkedout()
        return f"{in_use} in use, {in_use + pool.checkedin()} open, {pool.size()} at most"


db = Database()
"""The app's one database. See the module's docstring."""


