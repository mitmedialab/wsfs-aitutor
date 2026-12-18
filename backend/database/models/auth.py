from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import Field


class AfterAuthRedirect(
    Factory,
    tablename("plural"),
    table=True,
):
    """Where a sign-in in progress should land, by its OAuth `state`. Deleted
    once the sign-in finishes (`routes.auth.get_redirect_uri`)."""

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
