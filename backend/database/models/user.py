from database.sqlmodel_utils.associations import ForeignKeyField, ID
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from utils.cache import LruCache


from sqlmodel import SQLModel, Field, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from typing import Annotated, ClassVar, Literal, cast

RoleType = Literal["student", "admin", "instructor", "assistant"]


class User(Factory, tablename("plural"), table=True):
    email: str = Field(index=True, unique=True, nullable=False)
    # NOTE: Currently the role does not have this enum constraint for RoleType
    role: str = Field(nullable=False, default="student")
    refresh_token_version: int = Field(
        nullable=False, default=0, description="The version of the refresh token."
    )

    email_cache: ClassVar = LruCache[str](200)
    role_cache: ClassVar = LruCache[RoleType](200)
    is_admin_cache: ClassVar = LruCache[bool](20)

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

    @classmethod
    async def Is_Role(cls, session: AsyncSession, id: ID, query: RoleType):
        if cls.role_cache.has(id):
            return cls.role_cache.get(id) == query
        role = (
            await session.exec(select(User.role).where(User.id == id))
        ).one_or_none()
        if role is None:
            return False
        value = role == query
        cls.role_cache.insert(id, role)  # type: ignore
        return value

    @classmethod
    async def Get_Role(cls, session: AsyncSession, id: ID) -> RoleType | None:
        if cls.role_cache.has(id):
            return cls.role_cache.get(id)
        role = (
            await session.exec(select(User.role).where(User.id == id))
        ).one_or_none()
        if role is None:
            return None
        role = cast(RoleType, role)
        cls.role_cache.insert(id, role)
        return role

    async def is_role(self, session: AsyncSession, query: RoleType):
        return await User.Is_Role(session, self.id, query)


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
