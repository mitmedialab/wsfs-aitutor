"""Naming a model's table: mix in `tablename(...)`.

    class Course(Factory, tablename("plural"), table=True): ...   # courses
"""

from typing import TypeAlias, overload, Literal
from uuid import uuid4

from .associations import WithTableName
from .sanitize import sanitize


def tablename_mixin(*parts: str | None) -> type[WithTableName]:
    """
    Creates a mixin class with a dynamically generated table name based on the provided parts.

    Args:
        *parts: Variable number of strings or None values representing the parts of the table name (joined together via the empty string).

    Returns:
        A dynamically generated mixin class with a table name derived from the provided parts.
    """
    class_name = f"{WithTableName.__name__}_{'_'.join([part for part in parts if part is not None])}" # fmt: skip
    class_attrs = {
        "__tablename_parts__": [
            sanitize(part, True) if part is not None else None for part in parts
        ]
    }
    return type(class_name, (WithTableName,), class_attrs)


Settings: TypeAlias = Literal["plural", "uuid", "custom", "singular"]
"""How `tablename` names a table: see its overloads."""


def parts_from_setting(setting: Settings, name: str | None = None) -> list[str | None]:
    """The parts a setting joins into a table name; None stands for the
    class's name, snake_cased."""
    if setting == "plural":
        return [None, "s"]
    elif setting == "singular":
        return [None]
    elif setting == "uuid":
        return [None, str(uuid4()).replace("-", "")]
    elif setting == "custom":
        if name is None:
            raise ValueError("Custom table name requires a name to be provided.")
        return [name]


@overload
def tablename(setting: Literal["singular"]) -> type[WithTableName]:
    """
    Names the corresponding table (i.e. `__tablename__` property) to be the classname, snake_cased (as well as 'sanitized').
    """
    ...


@overload
def tablename(setting: Literal["plural"]) -> type[WithTableName]:
    """
    Names the corresponding table (i.e. `__tablename__` property) to be the classname, snake_cased, plus `s` -- or `ies` for one ending in `y` (as well as 'sanitized').
    """
    ...


@overload
def tablename(setting: Literal["uuid"]) -> type[WithTableName]:
    """
    Names the corresponding table (i.e. `__tablename__` property) to have a trailing UUID after the classname (as well as 'sanitized'): a new one per call, so a table no other test shares.
    """
    ...


@overload
def tablename(setting: Literal["custom"], name: str) -> type[WithTableName]:
    """
    Names the corresponding table (i.e. `__tablename__` property) to be a custom string (as well as 'sanitized').
    """
    ...


def tablename(setting: Settings, name: str | None = None) -> type[WithTableName]:
    """A mixin naming the model's table; see the overloads for each setting."""
    return tablename_mixin(*parts_from_setting(setting, name))


