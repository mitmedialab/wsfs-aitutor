# pyright: reportMissingParameterType=false
from abc import ABC as IsAbstractClass
from datetime import datetime, UTC
from uuid import UUID, uuid4
from typing import Annotated, Any, TypeAlias, TypeVar, Literal, Protocol

from sqlmodel import Field, SQLModel, TIMESTAMP
from sqlalchemy.orm import declared_attr

from .sanitize import snake_and_sanitize

ID = UUID
"""Every model's id type."""

get_id = uuid4
"""Makes a new id."""


class WithID(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    """A base class for models that have an ID (UUID, specifically)."""

    id: ID = Field(
        default_factory=get_id,
        primary_key=True,
        nullable=False,
        description="Unique identifier for the model (used as primary_key).",
    )
    """The unique identifier for the model (used as primary_key). No
    separate index, as `WithMintedID`'s has none: the primary key is one,
    and a second on the same column only costs every insert and the disk."""


def now(zone=UTC):
    return datetime.now(zone)


def TimestampField(*, index: bool = True):
    """`index=False` where nothing asks for a table's rows by when they were
    made: a class that inherits `WithTime` then declares its own."""
    return Field(
        sa_type=TIMESTAMP(timezone=True),  # pyright: ignore[reportArgumentType]
        nullable=False,
        index=index,
        default_factory=now,
        description="The time the model was created.",
    )


class WithTime(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    """A base class for models that have a timestamp (defaults to when model is created)"""

    timestamp: datetime = TimestampField()

    """The time the model was created."""


def compute_tablename(name: str, parts: list[str | None]) -> str:
    """Join `parts` into a table name, each None standing for `name`
    snake_cased. `ValueError` past Postgres's 63 characters.

    `[None, "s"]` of a name ending in `y` gives `ies`
    (`test_a_class_ending_in_y_names_a_plural_table_ending_in_ies`).
    """
    name = snake_and_sanitize(name)
    if len(parts) >= 2 and parts[0] is None and parts[1] == "s" and name[-1] == "y":
        name = name[:-1] + "ie"
    tablename = "".join(
        (
            [part if part is not None else name for part in parts]
            if len(parts) > 0
            else [name]
        )
    )
    if len(tablename) > 63:
        raise ValueError(
            f"Computed table name '{tablename}' is too long. The maximum length is 63 characters. Consider shortening your branch name."
        )
    return tablename


class WithTableName(  # pyright: ignore[reportUnsafeMultipleInheritance]
    SQLModel, IsAbstractClass
):
    """A base class for models that specify their own tablename (instead of letting SQLModel do it automatically)."""

    __tablename_parts__: list[str | None] = []
    """The parts of the tablename. If a part is None, it will be replaced with the (lowercase and sanitized) class name."""

    @declared_attr  # pyright: ignore[reportArgumentType]
    def __tablename__(  # pyright: ignore[reportIncompatibleVariableOverride]
        cls,
    ) -> str:
        """The name of the table in the database."""
        return compute_tablename(cls.__name__, cls.__tablename_parts__)

    @classmethod
    def Get_Tablename(cls) -> str:
        """The model's table name."""
        return (
            cls.__tablename__
        )  # pyright: ignore[reportUnknownMemberType, reportReturnType, reportUnknownVariableType]


TWithTablename = TypeVar("TWithTablename", bound=WithTableName)

TID = TypeVar("TID")


class HasID(Protocol[TID]):
    id: TID


TWithTableNameAndID = TypeVar("TWithTableNameAndID", bound=WithTableName | HasID[ID])


def get_tablename(table: type[TWithTablename | TWithTableNameAndID]):
    withTableName: WithTableName = table  # pyright: ignore[reportAssignmentType]
    return withTableName.Get_Tablename()


OnDelete: TypeAlias = Literal["CASCADE", "SET NULL", "RESTRICT"]
"""What happens to a row when the row its foreign key points at is deleted."""


def ForeignKeyField(
    table: type[TWithTableNameAndID] | str,
    *,
    nullable: bool = False,
    index: bool = True,
    description: str | None = None,
    ondelete: OnDelete | None = "RESTRICT",
) -> Any:
    """A column holding the id of a row of `table` (a model, or a table's name).

    Indexed and not nullable unless told otherwise. A parent can't be deleted
    while the row is there (`RESTRICT`), so that no one `DELETE` takes a term of
    work with it. Say `ondelete="CASCADE"` for a row that is worth nothing
    without its parent: a cache, a credential, a membership, a setting.
    `SET NULL` needs `nullable=True` (`ValueError` without).

    Type the attribute as `ID` (`ID | None` when nullable): the annotation,
    not this function, is what SQLModel gives the column its type from.

        course_id: ID = ForeignKeyField(Course)
    """

    if isinstance(table, str):
        clsName = table
        tableName = table
    else:
        clsName = table.__name__
        tableName = get_tablename(table)

    foreign_key = f"{tableName}.id"

    description = (
        description or f"The id of the associated {clsName} model (table: {tableName})."
    )

    if ondelete is None:
        return Field(
            foreign_key=foreign_key,
            nullable=nullable,
            index=index,
            description=description,
        )
    elif ondelete == "SET NULL":
        if nullable:
            return Field(
                foreign_key=foreign_key,
                nullable=True,
                index=index,
                description=description,
                ondelete="SET NULL",
            )
        else:
            raise ValueError(
                f"Cannot set ondelete='SET NULL' for non-nullable foreign key to {clsName}."
            )
    else:
        return Field(
            foreign_key=foreign_key,
            nullable=nullable,
            index=index,
            description=description,
            ondelete=ondelete,
        )
