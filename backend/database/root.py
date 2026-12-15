"""The app's one `Database` and its instance `db`.

Everything that talks to Postgres goes through `db`: the routes (via
`session_dependency`), wsfs and the tutor (typed against `Database`, handed
`db`), alembic's url (from `database.config`), and the tests' `test_db`
fixture. Nothing connects at import: `connect` runs in the app's lifespan, or
on the first `session()` when `autoconnect` is left on.
"""

from database.config import Config, ConfigFromEnvironment, config_to_url, PostgresAddOn
import database.models.metadata

from contextlib import asynccontextmanager
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import create_async_engine, AsyncEngine, async_sessionmaker
from sqlmodel import SQLModel, Session, text
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

extensions = ["vector"]

POOL_SIZE = 10
"""Connections kept open and reused."""

MAX_OVERFLOW = 40
"""Connections opened above `POOL_SIZE` under load, and CLOSED when returned.

Which is why the two are not interchangeable: a burst served out of overflow
pays a Postgres handshake per request and throws the connection away after,
every time the burst repeats. Growing `POOL_SIZE` is what buys throughput;
this is only what stops a spike being an error.
"""

CAPACITY = POOL_SIZE + MAX_OVERFLOW
"""The hard ceiling. Ask for connection 51 and you wait, then fail.

Read by the admission gate, which is sized below it -- see
`utils.admission`. It has to be a number this module states rather than one
`connect` keeps to itself, because a limit nobody outside can read is a limit
everybody outside has to guess.

WHY NOT NEARER POSTGRES'S 100, measured rather than assumed (2026-12): 120
clients reconnecting at once, against a pool of 50 and one of 90. The larger
pool refused fewer Initializes (42 against 67, all retried and served) and
made every save slower to do it -- 1.0 s median instead of 0.64, 2.6 s at p99
instead of 1.5 -- because the limit under that load is this one process's
CPU, not connections: more requests in flight only means each waits longer
for the event loop. Raise this alongside more processes, not instead of them.
"""

extension_commands = [
    text(f"CREATE EXTENSION IF NOT EXISTS {extension}") for extension in extensions
]


class Database:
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
        # Default pool size
        pool_size=POOL_SIZE,
        # Postgres allows 100 connections by default; this pool's ceiling is
        # POOL_SIZE + MAX_OVERFLOW = 50, leaving room for psql, migrations and
        # whatever else reaches the same database.
        max_overflow=MAX_OVERFLOW,
        null_pool=False,
    ):
        if self.__connected:
            return  # Should raise error? Or log? Currently helpful for testing, where the connection is made in a fixture
        if not null_pool and pool_size + max_overflow != CAPACITY:
            # `CAPACITY` is what the admission gate is sized against. A pool
            # built to a different number would leave that gate quietly wrong,
            # which is worse than refusing to start.
            raise ValueError(
                f"pool of {pool_size}+{max_overflow} contradicts CAPACITY={CAPACITY}; "
                "change the constants together or the admission gate is mis-sized"
            )
        url = config_to_url(config, addon=addon)
        # Without the password: this lands in the server's log.
        shown = make_url(url).render_as_string(hide_password=True)
        print(f"Connecting to database at {shown}", null_pool)
        self.engine = (
            create_async_engine(url, echo=echo, poolclass=NullPool)
            if null_pool
            else create_async_engine(
                url, echo=echo, pool_size=pool_size, max_overflow=max_overflow
            )
        )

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
        await self.engine.dispose()

    def sync_session(self, autoconnect=True) -> Session:
        if not self.__connected and autoconnect:
            self.connect()
        return Session(self.engine.sync_engine)

    @asynccontextmanager
    async def session(
        self, autoconnect=True, *, force_no_expire_on_commit=False
    ) -> AsyncGenerator[AsyncSession, None]:
        """
        Returns an async session. If autoconnect is True, the database will be connected if it is not already connected (using a configuration retrieved from environment variables).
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

    async def session_dependency(
        self, autoconnect=True
    ) -> AsyncGenerator[AsyncSession, None]:
        """
        Session dependency for FastAPI.
        The only difference from `self.session(...)` (beyond logging) is that this function is not decorated as `asynccontextmanager`, since FastAPI wants/needs to do that for us.
        @see https://github.com/tiangolo/fastapi/discussions/9054
        """
        print(f"Before session checkout: {self.pool_status()}")
        async with self.session(autoconnect=autoconnect) as session:
            yield session
        print(f"After session checkout: {self.pool_status()}")

    def pool_status(self):
        # if engine exists
        if hasattr(self, "engine"):
            return self.engine.pool.status()


db = Database()


def create_all_registered_tables_sync(database: Database):
    SQLModel.metadata.create_all(database.engine.sync_engine)
