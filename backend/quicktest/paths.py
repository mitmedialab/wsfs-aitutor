"""Where the warm test server for this checkout keeps its socket, lock, log and caches.

Standard library only: the client imports this before it knows whether a
server, or the venv it runs in, is up.

Under the system temp dir rather than the repo, because a unix socket's path is
capped at about 107 bytes and a worktree's path alone can come close.
"""

from __future__ import annotations

import hashlib
import os
import pathlib
import re
import tempfile

BACKEND = pathlib.Path(__file__).resolve().parent.parent
"""The `backend/` directory: the server's working directory and import root."""


def runtime_dir(backend: pathlib.Path, dev_id: str | None) -> pathlib.Path:
    """The directory of the one server for `backend` under `dev_id`.

    One server per checkout and per stack: `dev_id` is `DEV_ID` as the
    environment gives it, `None` when unset, and it chooses the database the
    way `cli/instance.sh` does. So a worktree, the main checkout, and a run
    with `DEV_ID=other` each get a server of their own, each against its own
    database. Unset and empty are different stacks there, so they are here;
    the id is normalised as instance.sh normalises it.
    """
    stack = "\0unset" if dev_id is None else re.sub(r"[^a-z0-9_-]", "-", dev_id.lower())
    key = hashlib.sha1(f"{backend}\0{stack}".encode()).hexdigest()[:12]
    return pathlib.Path(tempfile.gettempdir()) / f"quicktest-{key}"


RUNTIME = runtime_dir(BACKEND, os.environ.get("DEV_ID"))
"""This checkout's and this stack's server directory."""

SOCKET = RUNTIME / "server.sock"
LOCK = RUNTIME / "server.lock"
LOG = RUNTIME / "server.log"
THIRD_PARTY = RUNTIME / "third-party.json"
"""Modules the app imports from outside `backend/`, recorded by a warm process
so the next base process can import them before forking one."""
