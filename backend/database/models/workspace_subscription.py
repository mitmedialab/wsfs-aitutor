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
    """
    A model for a workspace subscription, which details how a single user is connected to a specific workspace (which may or may not be shared).
    """

    pass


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
