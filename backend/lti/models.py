"""What this tool remembers about the LMSs that launch it (LTI 1.3).

In LTI the LMS is the *platform* and this app is the *tool*. An administrator
registers each platform here (`LtiPlatform`, with its deployments); nothing
else may launch this app. See `LTI.md` at the repository's root.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, ClassVar, cast

from sqlalchemy import TIMESTAMP, UniqueConstraint
from sqlalchemy.sql.schema import SchemaItem
from sqlalchemy.types import TypeEngine
from sqlmodel import Field

from database.models.course import Course
from database.models.user import User
from database.sqlmodel_utils.associations import ID, ForeignKeyField, WithID
from database.sqlmodel_utils.tablenames import tablename
from utils.time import now

_WHEN = cast(type[TypeEngine[Any]], TIMESTAMP(timezone=True))


def _name_table(part: str):
    return tablename("custom", f"lti_{part}")


class LtiPlatform(WithID, _name_table("platforms"), table=True):
    """An LMS registration: what the LMS's administrator was given, and gave.

    `issuer` alone does not name a platform: Canvas uses one issuer for every
    institution it hosts. The pair with `client_id` does.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("issuer", "client_id"),
    )

    name: str = Field(nullable=False, description="What the admin panel calls it.")
    issuer: str = Field(nullable=False, description="The platform's `iss`, exactly.")
    client_id: str = Field(nullable=False, description="This tool's id at the platform.")
    auth_url: str = Field(nullable=False, description="The platform's OIDC authentication endpoint.")
    jwks_url: str = Field(nullable=False, description="Where the platform publishes its public keys.")
    trust_email: bool = Field(
        default=False,
        nullable=False,
        description=(
            "Whether a launch may sign somebody in to an existing account by the email "
            "the platform sends. Off, a launch whose email belongs to an existing "
            "account is refused rather than matched."
        ),
    )
    created_at: datetime = Field(default_factory=now, sa_type=_WHEN, nullable=False)


class LtiDeployment(WithID, _name_table("deployments"), table=True):
    """A deployment of this tool in a platform. Launches name one, and an
    unknown one is refused."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("platform_id", "deployment_id"),
    )

    platform_id: ID = ForeignKeyField(LtiPlatform, index=False, ondelete="CASCADE")  # led by a unique or composite index, which serves as its index
    deployment_id: str = Field(nullable=False)


class LtiPerson(WithID, _name_table("people"), table=True):
    """Who a platform's user is here.

    Keyed on the platform's `sub`, which is stable and opaque, never on email,
    which a platform may withhold or change.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (UniqueConstraint("platform_id", "sub"),)

    platform_id: ID = ForeignKeyField(LtiPlatform, index=False, ondelete="CASCADE")  # led by a unique or composite index, which serves as its index
    sub: str = Field(nullable=False)
    user_id: ID = ForeignKeyField(User, ondelete="CASCADE")


class LtiContext(WithID, _name_table("contexts"), table=True):
    """A course in a platform that has launched this tool, and the course here
    it is connected to, once an administrator connects it.

    Only a connected context enrolls the people it launches.

    Per deployment: LTI promises a context's id is unique only within one, and
    a platform that serves several institutions under one registration tells
    them apart by deployment alone.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("platform_id", "deployment_id", "context_id"),
    )

    platform_id: ID = ForeignKeyField(LtiPlatform, index=False, ondelete="CASCADE")  # led by a unique or composite index, which serves as its index
    deployment_id: str = Field(nullable=False)
    context_id: str = Field(nullable=False)
    title: str | None = Field(default=None, nullable=True)
    label: str | None = Field(default=None, nullable=True)
    course_id: ID | None = ForeignKeyField(Course, nullable=True, ondelete="SET NULL")
    last_launch_at: datetime = Field(default_factory=now, sa_type=_WHEN, nullable=False)


class LtiLaunch(_name_table("launches"), table=True):
    """A login begun and not yet finished: the `state` sent to the platform,
    and the `nonce` its id_token must carry. Used once, then deleted."""

    state: str = Field(primary_key=True)
    nonce: str = Field(nullable=False)
    platform_id: ID = ForeignKeyField(LtiPlatform, ondelete="CASCADE")
    expires_at: datetime = Field(sa_type=_WHEN, nullable=False)


class LtiToolKey(_name_table("tool_keys"), table=True):
    """This tool's own signing key, made on first use when `LTI_PRIVATE_KEY`
    is not set. Its public half is what `/lti/jwks.json` publishes."""

    kid: str = Field(primary_key=True)
    private_pem: str = Field(nullable=False)
    created_at: datetime = Field(default_factory=now, sa_type=_WHEN, nullable=False)


TABLES = (LtiPlatform, LtiDeployment, LtiPerson, LtiContext, LtiLaunch, LtiToolKey)
