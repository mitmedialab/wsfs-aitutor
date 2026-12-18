"""Which warm server a run talks to: one per checkout and per stack.

A server is tied to one database for its whole life, so two runs that would
use different databases must never share one.
"""

from __future__ import annotations

import pathlib

from quicktest.paths import runtime_dir

BACKEND = pathlib.Path("/work/checkout/backend")


def test_each_checkout_gets_a_server_of_its_own():
    assert runtime_dir(BACKEND, None) != runtime_dir(
        pathlib.Path("/work/other/backend"), None
    )


def test_each_stack_of_a_checkout_gets_a_server_of_its_own():
    """`DEV_ID` chooses the database (`cli/instance.sh`), and unset is not
    empty there: unset takes the worktree's name, empty means no id."""
    servers = {runtime_dir(BACKEND, dev_id) for dev_id in (None, "", "qt", "demo")}
    assert len(servers) == 4


def test_a_dev_id_names_the_stack_instance_sh_would_name():
    """instance.sh lowercases the id and turns anything but `[a-z0-9_-]` into
    `-`, so these name the same stack, and so the same server."""
    assert runtime_dir(BACKEND, "QT") == runtime_dir(BACKEND, "qt")
    assert runtime_dir(BACKEND, "my stack!") == runtime_dir(BACKEND, "my-stack-")


def test_the_socket_path_fits_however_deep_the_checkout_is():
    """A unix socket's path is capped at 107 bytes; the checkout's path is
    hashed, not spelled out."""
    deep = (
        pathlib.Path("/" + "/".join(["a-rather-long-directory-name"] * 12)) / "backend"
    )
    assert len(str(runtime_dir(deep, "a-stack-id") / "server.sock")) < 100
