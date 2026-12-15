from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import Field


class AfterAuthRedirect(
    Factory,
    tablename("plural"),
    table=True,
):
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
