"""Making tables and handling rows in bulk, mostly for tests: the app's own
tables are made by alembic's migrations."""

from sqlalchemy.orm.session import Session
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel import SQLModel, Table, delete


def get_table_from_model(model: type[SQLModel]) -> Table:
    """The `Table` a `table=True` model maps to."""
    return (
        model.__table__  # pyright: ignore[reportUnknownMemberType, reportAttributeAccessIssue, reportUnknownVariableType]
    )


async def refresh_all(db: AsyncSession, *models: SQLModel):
    """Reload each instance from the database, one query each."""
    for model in models:
        await db.refresh(model)


async def delete_all(db: AsyncSession, *models: SQLModel):
    """Mark each instance for deletion. Nothing is committed."""
    for model in models:
        await db.delete(model)


def create_tables_sync(session: Session, tables: list[Table]):
    """Create `tables` that don't exist yet, in one transaction on a
    connection of their own; an empty list means every registered table."""
    bind = session.get_bind()
    (
        SQLModel.metadata.create_all(bind, tables)
        if len(tables) > 0
        else SQLModel.metadata.create_all(bind)
    )


async def create_tables_for_models(session: AsyncSession, *models: type[SQLModel]):
    """Create the tables of `models` that don't exist yet. Ones that do are
    left as they are, even if their columns differ.

    NEVER RAISES. If any table can't be made, none of them is (they are made
    in one transaction), the error is printed, and the call returns as if it
    had worked. The usual cause is a parent table neither made yet nor named
    in the same call (`CourseEnrollment` without `Course`); the first sign
    of it is a later query failing with `relation ... does not exist`. See
    `test_a_missing_parent_table_fails_the_whole_batch_silently`.

    `session` only lends its engine: the tables are made on a connection of
    their own, so its transaction is untouched either way.
    """
    try:
        await session.run_sync(
            create_tables_sync, tables=[get_table_from_model(model) for model in models]
        )
    except Exception as e:
        print(f"Exception trying to create tables for models {models}: {e}")


async def delete_rows_for_models(session: AsyncSession, *models: type[SQLModel]):
    """Delete every row of each model's table. Nothing is committed."""
    for model in models:
        _ = await session.execute(delete(model))  # pyright: ignore[reportDeprecated]


class ModelTracker:
    """Instances a test made, kept so they can be reloaded together.

    `refresh` reads every tracked instance from the database again: what a
    route changed, in a session of its own, then shows. The fixtures in
    `conftest.py` share one per test (`test_model_tracker`).
    """

    session: AsyncSession
    models: list[SQLModel]

    def __init__(self, session: AsyncSession, *models: SQLModel):
        self.session = session
        self.models = list(models)

    def track(self, *models: SQLModel):
        """Add instances; returns the tracker, to chain."""
        self.models.extend(models)
        return self

    async def refresh(self):
        """Reload every tracked instance; returns the tracker, to chain."""
        await refresh_all(self.session, *self.models)
        return self

    async def get_type(self, Model: type[SQLModel]):
        """The tracked instances of `Model`, in the order they were tracked."""
        return [model for model in self.models if isinstance(model, Model)]
