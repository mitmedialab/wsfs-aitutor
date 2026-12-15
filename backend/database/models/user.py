from database.sqlmodel_utils.associations import ForeignKeyField, ID
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from utils.cache import LruCache


from sqlmodel import SQLModel, Field, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from typing import ClassVar


class User(Factory, tablename("plural"), table=True):
    """An account. Sign-ins find one (by email; an LTI launch by the
    platform's user) and, apart from development's and an LTI launch's,
    never make one."""

    email: str = Field(index=True, unique=True, nullable=False)
    """Unique, and matched exactly: sign-ins lowercase what they are given,
    so an account stored with capitals is found by none of them but an LTI
    launch, which compares lowercased."""
    platform_admin: bool = Field(
        nullable=False,
        default=False,
        sa_column_kwargs={"server_default": "false"},
        description=(
            "Administers every course and the platform itself. The only role"
            " a user has outside a course; course roles are on enrolments."
        ),
    )
    refresh_token_version: int = Field(
        nullable=False, default=0, description="The version of the refresh token."
    )
    """Bumped by a logout, which ends every refresh token made with an
    earlier one (`routes.auth`)."""

    email_cache: ClassVar = LruCache[str](200)

    @classmethod
    async def Get_Email(cls, session: AsyncSession, id: ID):
        """A user's email, or None for no such user. Cached for the life of
        the process: emails are never changed."""
        if cls.email_cache.has(id):
            return cls.email_cache.get(id)
        value = (
            await session.exec(select(User.email).where(User.id == id))
        ).one_or_none()
        if value is None:
            return None
        cls.email_cache.insert(id, value)
        return value


class WithUserReference(SQLModel, IsAbstractClass):
    user_id: ID = ForeignKeyField(
        User,
        nullable=False,
        description="The id of the user associated with this item.",
        index=True,
    )

    @classmethod
    def MatchToUser(cls):
        """The join condition to `User`: `.join(User, X.MatchToUser())`."""
        return and_(cls.user_id == User.id)
