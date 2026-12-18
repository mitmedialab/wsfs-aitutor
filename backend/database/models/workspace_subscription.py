from database.models.user import WithUserReference
from database.models.workspace import WithWorkspaceReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlmodel import Field, SQLModel

from abc import ABC as IsAbstractClass


class WorkspaceSubscription(
    WithUserReference,
    WithWorkspaceReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """One person's way into one `work` workspace: its owner holds one from
    the start, and joining makes another. Holding one is not the whole rule:
    `routes/filesystems.access_to` also asks the course."""

    by_guest_link: bool = Field(
        nullable=False,
        default=False,
        sa_column_kwargs={"server_default": "false"},
        description=(
            "Made by opening the workspace's guest link. Counts without an"
            " enrollment, while the activity allows guest links; revoking the"
            " link deletes it."
        ),
    )


class WithWorkspaceSubscriptionReference(SQLModel, IsAbstractClass):
    """
    A base class for models that have a reference to a workspace subscription.
    """

    workspace_subscription_id: ID = ForeignKeyField(
        WorkspaceSubscription,
        nullable=False,
        description="The id of the associated workspace subscription.",
    )
    """The id of the associated workspace subscription."""
