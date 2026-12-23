from database.sqlmodel_utils.associations import now
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from datetime import datetime

from sqlalchemy import TIMESTAMP, text
from sqlmodel import Field


class AfterAuthRedirect(
    Factory,
    tablename("plural"),
    table=True,
):
    """Where a sign-in in progress should land, by its OAuth `state`. Deleted
    once the sign-in finishes (`routes.auth.get_redirect_uri`), or a day after
    it began (`routes.auth.create_state`)."""

    state: str = Field(
        index=True,
        nullable=False,
        unique=True,
        description="The state parameter used to correlate the authentication request and response.",
    )
    route: str = Field(
        nullable=False,
        description="The route to redirect to after authentication. If not provided, defaults to the home page.",
    )
    created_at: datetime = Field(
        sa_type=TIMESTAMP(timezone=True),  # pyright: ignore[reportArgumentType]
        nullable=False,
        default_factory=now,
        sa_column_kwargs={"server_default": text("now()")},
        description="When the sign-in began.",
    )
