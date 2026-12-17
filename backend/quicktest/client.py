"""Run backend tests on the warm server (see server.py), starting it if need be.

    backend/cli/quicktest.sh backend/routes/__tests__/auth.py::test_a_live_session_is_renewed
    backend/cli/quicktest.sh backend/routes/__tests__/auth.py -x -k cookie
    backend/cli/quicktest.sh                     # everything
    backend/cli/quicktest.sh --status | --stop | --restart | --log-path
    backend/cli/quicktest.sh --json ...          # events as JSON lines (the editor extension)
    backend/cli/quicktest.sh --debug ...         # wait for a debugger (debugpy) to attach first

Arguments are pytest's. Test paths may be given relative to wherever you are;
they are rewritten relative to `backend/`, where the server runs.

The server runs every test against an empty database called `quicktest` in
this checkout's dev database container, with the LLM keys blanked whatever
`backend/.env` says (server.py lists what it pins). Otherwise it keeps the
environment of the run that started it: `--restart` after changing it.

Standard library only, and run with the system python, so asking a warm
server for a test costs no interpreter start-up beyond this file.
"""

from __future__ import annotations

import json
import os
import pathlib
import socket
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from quicktest.paths import BACKEND, LOG, RUNTIME, SOCKET  # noqa: E402

START_TIMEOUT = 60.0
PYTHON = BACKEND / ".venv" / "bin" / "python"
"""The backend's venv, where `poetry install --with test` puts it."""

TAKES_A_VALUE = {"-k", "-m", "-p", "-W", "-o", "--maxfail", "--tb", "--durations"}
"""pytest options whose next argument is a value, never a path to rewrite."""


def connect() -> socket.socket:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(str(SOCKET))
    return s


def try_connect() -> socket.socket | None:
    try:
        return connect()
    except (FileNotFoundError, ConnectionRefusedError):
        return None


def database_env() -> dict[str, str]:
    """How to reach this checkout's dev database, starting it if it is down:
    `DB_HOST`, its credentials, and what the server checks it reached."""
    out = subprocess.run(
        ["bash", str(BACKEND / "quicktest" / "db-env.sh")],
        capture_output=True,
        text=True,
        check=False,
    )
    if out.returncode != 0:
        sys.stderr.write(out.stderr)
        sys.exit("quicktest: could not reach this checkout's database (see above)")
    return dict(line.split("=", 1) for line in out.stdout.splitlines() if "=" in line)


def start_server() -> None:
    """Start a server in the background, detached from this process.

    Its database is always the one `db-env.sh` finds for this checkout: a
    `DB_HOST` already in the environment (a dev container sets one for the
    default stack) is replaced, never used.
    """
    if not PYTHON.exists():
        sys.exit(
            f"quicktest: no backend venv at {PYTHON}.\n"
            "Make one with: cd backend && POETRY_VIRTUALENVS_IN_PROJECT=true poetry install --with test"
        )
    env = {**os.environ, **database_env()}
    RUNTIME.mkdir(parents=True, exist_ok=True)
    with open(LOG, "ab") as log:
        subprocess.Popen(
            [str(PYTHON), "-m", "quicktest.server"],
            cwd=BACKEND,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def ensure_server() -> socket.socket:
    conn = try_connect()
    if conn is not None:
        return conn
    # stderr, so a --json reader's stdout stays nothing but events.
    sys.stderr.write(f"quicktest: starting a server (log: {LOG})\n")
    start_server()
    deadline = time.monotonic() + START_TIMEOUT
    while time.monotonic() < deadline:
        conn = try_connect()
        if conn is not None:
            return conn
        time.sleep(0.05)
    sys.exit(f"quicktest: the server did not start; see {LOG}")


def command(name: str) -> dict | None:
    """The server's answer to `status` or `stop`; `None` when no server is
    running, or the one there is on its way out."""
    conn = try_connect()
    if conn is None:
        return None
    data = b""
    try:
        conn.sendall((json.dumps({"command": name}) + "\n").encode())
        while chunk := conn.recv(65536):
            data += chunk
    except (ConnectionResetError, BrokenPipeError):
        return None
    finally:
        conn.close()
    return json.loads(data) if data else None


def send_run(payload: bytes) -> tuple[socket.socket, bytes]:
    """Hand a run to the server, and return its connection with the first
    bytes of the answer.

    A server on its way out (a file it watches changed, or it was idle an
    hour) can accept a connection and then drop it unanswered. A run that
    got nothing back was never started, so it goes to a fresh server, once.
    See `__tests__/client.py`.
    """
    for _ in range(2):
        conn = ensure_server()
        try:
            conn.sendall(payload)
            first = conn.recv(65536)
        except (ConnectionResetError, BrokenPipeError):
            first = b""
        if first:
            return conn, first
        conn.close()
        deadline = time.monotonic() + 5
        while SOCKET.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
    sys.exit(
        f"quicktest: the server closed the connection without running anything; see {LOG}"
    )


def stop() -> bool:
    if command("stop") is None:
        return False
    while SOCKET.exists():
        time.sleep(0.05)
    return True


def relative_to_backend(arg: str, cwd: str | None = None) -> str:
    """`arg`, with a path to an existing file or directory rewritten relative
    to `backend/`. A `path::test` node id keeps its `::` part; options, and
    anything that is not an existing path, are passed through unchanged."""
    if arg.startswith("-"):
        return arg
    path, sep, rest = arg.partition("::")
    candidate = os.path.abspath(os.path.join(cwd or os.getcwd(), path))
    if os.path.exists(candidate):
        return os.path.relpath(candidate, BACKEND) + sep + rest
    return arg


def pytest_args(argv: list[str], cwd: str | None = None) -> list[str]:
    """The arguments as the server must see them: paths relative to
    `backend/`, and the value after `-k`, `-m` and the like left as it is
    even when a file of that name happens to exist."""
    out: list[str] = []
    value_next = False
    for arg in argv:
        out.append(arg if value_next else relative_to_backend(arg, cwd))
        value_next = arg in TAKES_A_VALUE
    return out


def main(argv: list[str]) -> int:
    as_json = "--json" in argv
    debug = "--debug" in argv
    argv = [a for a in argv if a not in ("--json", "--debug")]

    if argv[:1] == ["--log-path"]:
        print(LOG)
        return 0
    if argv[:1] == ["--status"]:
        status = command("status")
        print(
            json.dumps(status, indent=2) if status else "quicktest: no server running"
        )
        return 0
    if argv[:1] == ["--stop"]:
        print("quicktest: stopped" if stop() else "quicktest: no server running")
        return 0
    if argv[:1] == ["--restart"]:
        stop()
        argv = argv[1:]
        if not argv:
            ensure_server().close()
            return 0

    args = pytest_args(argv)
    if (
        not as_json
        and sys.stdout.isatty()
        and not any(a.startswith("--color") for a in args)
    ):
        args.append("--color=yes")

    request: dict = {"args": args, "debug": debug}
    if debug and os.environ.get("QUICKTEST_DEBUGPY_PATH"):
        # Where a debugpy is, when the backend's venv has none: the editor
        # extension passes the one its Python Debugger extension ships.
        request["debugpy_path"] = os.environ["QUICKTEST_DEBUGPY_PATH"]

    conn = None
    code = None
    try:
        conn, buffer = send_run((json.dumps(request) + "\n").encode())
        while True:
            *lines, buffer = buffer.split(b"\n")
            for line in lines:
                if as_json:
                    sys.stdout.write(line.decode() + "\n")
                    sys.stdout.flush()
                event = json.loads(line)
                if event["event"] == "exit":
                    code = event["code"]
                elif event["event"] == "output" and not as_json:
                    sys.stdout.write(event["text"])
                    sys.stdout.flush()
            if code is not None or not (chunk := conn.recv(65536)):
                break
            buffer += chunk
    except KeyboardInterrupt:
        return 130
    except ConnectionResetError:
        pass  # the server died mid-run: reported below
    finally:
        if conn is not None:
            conn.close()
    if code is None:
        sys.stderr.write(f"quicktest: the run ended without a result; see {LOG}\n")
        return 3
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
