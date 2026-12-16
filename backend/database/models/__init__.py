# Guarantees the registry is in place before any model module can define a
# table: Python imports this package before any `database.models.*` submodule.
from . import metadata  # noqa: F401
