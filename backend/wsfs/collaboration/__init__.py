"""Which collaboration service carries the rooms, and its server-side half.

`COLLABORATION` chooses, read here and nowhere else:

  none        the default: no service. Rooms are kept by this backend
              (`Local`), and a browser reaches them through the backend's own
              routes. For development and trying the app out; refused outside
              development and tests.
  y-sweet     a Y-Sweet server, self-hosted (`Y_SWEET_CONNECTION_STRING`).
  liveblocks  Liveblocks, hosted (`LIVEBLOCKS_SECRET_KEY`).
"""

from __future__ import annotations

import os
from typing import Literal, cast

from database.root import Database

from .asking import ServiceAway
from .liveblocks import Liveblocks
from .local import Local, RoomNotFound
from .memory import InMemory
from .names import RoomNames
from .protocol import ICollaboration, RefusedUpdate, UnreadableRoom
from .ysweet import YSweet

Kind = Literal["none", "y-sweet", "liveblocks"]
"""A value `COLLABORATION` may take."""

KINDS: tuple[Kind, ...] = ("none", "y-sweet", "liveblocks")

implementations: list[type[ICollaboration]] = [Liveblocks, YSweet, Local, InMemory]
"""Every implementation, listed so that the type checker holds each one to
`ICollaboration`."""


def read_collaboration_kind() -> Kind:
    """`COLLABORATION`, checked. Raises for a value it does not know, and for
    `none` anywhere but development and tests: a deployment needs a service."""
    kind = (os.environ.get("COLLABORATION") or "none").strip().lower()
    if kind not in KINDS:
        raise RuntimeError(
            f"COLLABORATION={kind!r}: expected one of {', '.join(KINDS)}"
        )
    if kind == "none" and os.environ.get("ENVIRONMENT") not in ("development", "test"):
        raise RuntimeError(
            "COLLABORATION=none is for development only: set COLLABORATION to "
            "y-sweet or liveblocks (see .env.example)"
        )
    return cast(Kind, kind)


def _require_variable(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"COLLABORATION={read_collaboration_kind()} needs {name} (see .env.example)")
    return value


def from_environment(database: Database) -> ICollaboration:
    """The server-side half of the chosen service, built from the environment.

    Connects to nothing yet. Raises `RuntimeError` as `read_collaboration_kind` does, and when
    the service's own setting (`Y_SWEET_CONNECTION_STRING`,
    `LIVEBLOCKS_SECRET_KEY`) is missing.
    """
    kind = read_collaboration_kind()
    if kind == "y-sweet":
        return YSweet(_require_variable("Y_SWEET_CONNECTION_STRING"), names=RoomNames(database))
    if kind == "liveblocks":
        return Liveblocks(_require_variable("LIVEBLOCKS_SECRET_KEY"))
    return Local(database)


__all__ = [
    "ICollaboration",
    "InMemory",
    "KINDS",
    "Kind",
    "Liveblocks",
    "Local",
    "RefusedUpdate",
    "RoomNotFound",
    "ServiceAway",
    "UnreadableRoom",
    "YSweet",
    "from_environment",
    "implementations",
    "read_collaboration_kind",
]
