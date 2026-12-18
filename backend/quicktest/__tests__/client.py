"""How the client turns a command line into the arguments the server runs.

The server runs pytest from `backend/`, while a person types paths from
wherever their shell is: the client rewrites the paths, and only the paths.
"""

from __future__ import annotations

import pathlib
import socket

import pytest

from quicktest import client
from quicktest.client import pytest_args, relative_to_backend
from quicktest.paths import BACKEND

THIS = "quicktest/__tests__/client.py"
"""This file, relative to `backend/`: a path that is sure to exist."""


def test_a_path_from_the_repository_root_is_made_relative_to_backend():
    assert (
        relative_to_backend(f"{BACKEND.name}/{THIS}", cwd=str(BACKEND.parent)) == THIS
    )


def test_a_node_id_keeps_its_test_and_parameters():
    node = f"{THIS}::test_x[case-1]"
    assert relative_to_backend(f"../{node}", cwd=str(BACKEND / "routes")) == node


def test_options_and_what_is_not_a_path_pass_through_unchanged():
    for arg in ("-x", "--tb=short", "no/such/file.py::test_x", "cookie"):
        assert relative_to_backend(arg, cwd=str(BACKEND.parent)) == arg


def test_the_value_after_k_is_never_taken_for_a_path():
    """`-k __tests__` from `backend/quicktest/` names a directory that exists
    there; it is still an expression, not a path."""
    here = str(BACKEND / "quicktest")
    assert pytest_args(["-k", "__tests__", "__tests__"], cwd=here) == [
        "-k",
        "__tests__",
        "quicktest/__tests__",
    ]


def test_a_run_dropped_by_a_server_on_its_way_out_goes_to_a_fresh_one(
    monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path
):
    """A server exits when a file it watches changes, and a run that reaches
    it in that moment is accepted and then dropped unanswered."""
    dying_socket, its_end = socket.socketpair()
    its_end.close()
    fresh, server_end = socket.socketpair()
    server_end.sendall(b'{"event": "exit", "code": 0}\n')
    servers = iter([dying_socket, fresh])
    monkeypatch.setattr(client, "ensure_server", lambda: next(servers))
    monkeypatch.setattr(client, "SOCKET", tmp_path / "gone.sock")

    conn, first = client.send_run(b'{"args": []}\n')

    assert conn is fresh
    assert first.startswith(b'{"event": "exit"')
    assert server_end.recv(100) == b'{"args": []}\n'
