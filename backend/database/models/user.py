from database.sqlmodel_utils.associations import ForeignKeyField, ID
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from utils.cache import LruCache


from sqlmodel import SQLModel, Field, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from typing import ClassVar


class User(Factory, tablename("plural"), table=True):
    email: str = Field(index=True, unique=True, nullable=False)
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

    email_cache: ClassVar = LruCache[str](200)

    @classmethod
    async def Get_Email(cls, session: AsyncSession, id: ID):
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
        return and_(cls.user_id == User.id)
