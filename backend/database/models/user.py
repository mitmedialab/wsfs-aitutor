from database.sqlmodel_utils.associations import ForeignKeyField, ID
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import SQLModel, Field, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass


class User(Factory, tablename("plural"), table=True):
    """An account. Sign-ins find one (by email; an LTI launch by the
    platform's user) and, apart from development's, an LTI launch's and a
    guest link's, never make one."""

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
            " a user has outside a course; course roles are on enrollments."
        ),
    )
    guest: bool = Field(
        nullable=False,
        default=False,
        sa_column_kwargs={"server_default": "false"},
        description=(
            "Made by opening a guest link, with a made-up email"
            " (`guest-…@guest.invalid`). Enrolled nowhere, and reaches only"
            " the workspaces guest links let them into."
        ),
    )
    """An account nobody signed up for: see `routes/workspace/guest_links.py`.
    Every write a guest makes still carries their id, as anybody's does."""
    refresh_token_version: int = Field(
        nullable=False, default=0, description="The version of the refresh token."
    )
    """Bumped by a logout, which ends every refresh token made with an
    earlier one (`routes.auth`)."""

    @classmethod
    async def Get_Email(cls, session: AsyncSession, id: ID):
        """A user's email, or None for no such user. Read from the database
        each time: nothing here is cached between requests."""
        return (
            await session.exec(select(User.email).where(User.id == id))
        ).one_or_none()


class WithUserReference(SQLModel, IsAbstractClass):
    user_id: ID = ForeignKeyField(
        User,
        nullable=False,
        description="The id of the user associated with this item.",
        index=True,
        ondelete="CASCADE",
    )

    @classmethod
    def MatchToUser(cls):
        """The join condition to `User`: `.join(User, X.MatchToUser())`."""
        return and_(cls.user_id == User.id)
