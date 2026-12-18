# pyright: reportExplicitAny=false, reportMissingParameterType=false
from abc import ABC as IsAbstractClass
from collections.abc import Coroutine
from typing import Any, Callable, TypeVar, Self

from sqlalchemy import ScalarResult
from sqlmodel import SQLModel, select
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlalchemy.exc import IntegrityError

from .management import refresh_all
from .associations import WithID, get_id

TSomeModel = TypeVar("TSomeModel", bound=SQLModel)


async def try_create(
    db: AsyncSession, element: TSomeModel, raise_on_exception=False
) -> TSomeModel | None:
    """Insert and commit `element`, and return it refreshed.

    On any error the session is rolled back and the error printed; then
    None, or the error itself with `raise_on_exception`.
    """
    try:
        db.add(element)
        await db.commit()
        await db.refresh(element)
        return element
    except Exception as e:
        print(f"Error trying to add {str(element)[:200]}: {str(e)[:200]}")
        await db.rollback()
        if raise_on_exception:
            raise e
        return None


async def try_create_all(
    db: AsyncSession, *elements: TSomeModel, raise_on_exception=False
) -> list[TSomeModel] | None:
    """`try_create` for several elements, in one commit: all are made, or
    none and None."""
    try:
        db.add_all(elements)
        await db.commit()
        await refresh_all(db, *elements)
        return list(elements)
    except Exception as e:
        print(f"Error trying to add {str(elements)[:200]}: {str(e)[:200]}")
        await db.rollback()
        if raise_on_exception:
            raise e
        return None


TSomeModelWithID = TypeVar("TSomeModelWithID", bound=WithID)


async def repeated_try_create(
    db: AsyncSession, element: TSomeModelWithID, max_attempts=5
) -> TSomeModelWithID | None:
    """`try_create`, retried with a new id after each `IntegrityError`, up to
    `max_attempts` times; then None.

    ANY integrity error is retried, not only an id that collided: a row that
    breaks another unique constraint (an email already taken, say) is tried
    `max_attempts` times and gives None. Any other error is raised, wrapped.
    See `test_a_clash_on_another_unique_column_gives_none`.
    """
    for _ in range(max_attempts):
        try:
            attempt = await try_create(db, element, True)
            if attempt is not None:
                return element
            raise Exception
        except IntegrityError:
            print(
                f"IntegrityError raised when trying to add {str(element)[:100]}. Retrying with new id..."
            )
            element.id = get_id()
            continue
        except Exception as e:
            raise Exception(
                f"Unexpected exception raised when trying to add {str(element)[:100]}: {str(e)[:200]}"
            )
    return None


DEFAULT_TRY_CREATE_MAX_ATTEMPTS = 5


class Factory(WithID, IsAbstractClass):
    """A UUID `id`, and helpers to find, make and delete rows of a model.

    CONDITIONS ARE LAMBDAS, one per condition, each given the model class:

        await User.Get(session, lambda cls: cls.email == email)
        await Enrollment.Get(session, lambda cls: cls.user_id == u, lambda cls: cls.course_id == c)

    Every condition must hold. Never join two with Python's `and` inside one
    lambda: `and` asks the first comparison for a bool, which SQLAlchemy
    cannot honestly give. For `==` it answers False, and only the first
    comparison reaches the query. See
    `test_every_condition_given_narrows_the_rows_and_python_and_does_not`.
    """

    @classmethod
    def Get(
        cls, db_session: AsyncSession, *conditions: Callable[[type[Self]], bool]
    ) -> Coroutine[Any, Any, ScalarResult[Self]]:
        """The rows matching every condition, as a result to call `.one()`,
        `.first()` or `.all()` on. No conditions: every row."""
        if len(conditions) == 0:
            return db_session.exec(select(cls))
        query = select(cls)
        for condition in conditions:
            query = query.where(condition(cls))
        return db_session.exec(query)

    @classmethod
    def Try_Create(
        cls,
        db_session: AsyncSession,
        instance: Self,
        max_attempts=DEFAULT_TRY_CREATE_MAX_ATTEMPTS,
    ) -> Coroutine[Any, Any, Self | None]:
        """Insert `instance`: see `repeated_try_create`. None if it could
        not be made."""
        return repeated_try_create(
            db_session,
            instance,
            max_attempts,
        )

    @classmethod
    def Try_Create_All(
        cls, db_session: AsyncSession, *instances: Self
    ) -> Coroutine[Any, Any, list[Self] | None]:
        """Insert every instance in one commit: see `try_create_all`."""
        return try_create_all(db_session, *instances)

    @classmethod
    async def Try_Get_Single(
        cls, db_session: AsyncSession, *conditions: Callable[[type[Self]], bool]
    ) -> Self | None:
        """The first row matching every condition, or None."""
        query = await cls.Get(db_session, *conditions)
        return query.first()

    @classmethod
    async def Get_Or_Create(
        cls,
        db_session: AsyncSession,
        instance: Self,
        *conditions: Callable[[type[Self]], bool],
    ) -> Self:
        """The first row matching every condition, or else `instance`, made.

        Not atomic: two callers at once may both make one. `ValueError` if
        `instance` can't be made, such as when the conditions miss a row
        that a unique column then clashes with.
        """
        result = await cls.Try_Get_Single(db_session, *conditions)
        result = (
            result if result is not None else await cls.Try_Create(db_session, instance)
        )
        if result is None:
            raise ValueError(f"Failed to create {cls.__name__}")
        return result

    @classmethod
    async def Delete(cls, db_session: AsyncSession, *instances: Self) -> None:
        """Delete the instances and commit. On an error the session is rolled
        back and the error printed, not raised."""
        try:
            for instance in instances:
                await db_session.delete(instance)
            await db_session.commit()
        except Exception as e:
            print(f"Error trying to delete {str(instances)[:100]}: {str(e)[:200]}")
            await db_session.rollback()

    async def delete(self, db_session: AsyncSession) -> None:
        """Delete this row and commit; see `Delete`."""
        await self.Delete(db_session, self)

    async def try_create(
        self, db_session: AsyncSession, max_attempts=DEFAULT_TRY_CREATE_MAX_ATTEMPTS
    ) -> Self | None:
        """Insert this instance; None if it could not be made."""
        return await self.Try_Create(db_session, self, max_attempts)

    async def create(
        self, db_session: AsyncSession, max_attempts=DEFAULT_TRY_CREATE_MAX_ATTEMPTS
    ) -> Self:
        """`try_create`, typed for the caller that treats the row as made.

        Still None at runtime if every attempt hit an integrity error. An id
        colliding five times is the case nobody writes code for; a clash on
        another unique column is not (see `repeated_try_create`).
        """
        return await self.Try_Create(  # pyright: ignore[reportReturnType]
            db_session, self, max_attempts
        )

    async def get_or_create(
        self, db_session: AsyncSession, *conditions: Callable[[type[Self]], bool]
    ) -> Self:
        """`Get_Or_Create`, with this instance as the one to make."""
        return await self.Get_Or_Create(db_session, self, *conditions)
