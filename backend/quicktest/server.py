"""A pytest server that keeps the app imported, so one test runs in about half a second.

    python -m quicktest.server      (from backend/; the client starts it for you)

A cold `pytest` spends seconds importing before it runs anything, most of it in
third-party packages (openai, anthropic, google-genai, boto3, sqlalchemy...)
that never change while you work, and the rest in the app's own modules. So
the work is split across three kinds of process, each forked from the one
above:

  BASE   imports the third-party modules (the list a warm process recorded
         last time; see `paths.THIRD_PARTY`), owns the socket clients connect
         to, and watches the app's files. Lives until `poetry.lock`, `.env` or
         this package changes, or an hour passes with nothing to do.
  WARM   forked from BASE; imports `conftest` and `main`, i.e. the app. When a
         file it imported (or any non-test `.py`) changes, BASE retires it and
         forks a fresh one, usually done before you next click run.
  RUN    forked from WARM, once per request: recreates the test database
         empty, runs `pytest.main` on the request's arguments, streams output
         and results back over the client's own connection, and exits. Nothing
         a test does can leak into the next one.

WHAT A TEST SEES is pinned by BASE before the app is imported (`pin_environment`),
so that `backend/.env`, which the app loads, cannot send a test anywhere real:
this checkout's dev database, under the name `quicktest` only; `ENVIRONMENT=test`,
as `cli/test.sh` sets it; and no LLM key, ever. The app's `load_dotenv` never
overrides a variable that is already set, even to "".

Runs are one at a time, because they share one database (`DB_NAME`, fixed
before the app is imported: `database.config` reads it at import). A client
that disconnects mid-run (Ctrl-C, a canceled run in the editor) has its run
killed.

Forking is only safe because importing the app starts no threads, opens no
sockets and leaves no event loop behind; BASE logs a warning if a module it
pre-imports ever starts a thread.

PROTOCOL. The client sends one JSON line, `{"args": [...]}` (pytest arguments,
paths relative to `backend/`; optionally `"debug": true` and `"debugpy_path"`)
or `{"command": "status" | "stop"}`, and reads JSON lines back until the
connection closes:

  {"event": "output", "text": ...}       pytest's terminal output, as it comes
  {"event": "started", "nodeid": ...}
  {"event": "test", "nodeid", "outcome", "duration", "message", "longrepr",
   "location": {"path", "line", "message"}, "output"}
  {"event": "debugging", "host", "port"} a debugger may attach there now
  {"event": "exit", "code": ...}         pytest's exit code; always last
"""

from __future__ import annotations

import fcntl
import importlib
import json
import os
import selectors
import signal
import socket
import sys
import threading
import time
import traceback
from collections import deque
from typing import Any, MutableMapping, NoReturn, cast

from quicktest.paths import BACKEND, LOCK, RUNTIME, SOCKET, THIRD_PARTY

DB_NAME = "quicktest"
"""The only database a run creates, empties and drops. Not configurable: any
other name in the dev container may be someone's data."""
IDLE_SECONDS = 60 * 60
POLL_SECONDS = 0.4
SELF = BACKEND / "quicktest"
RESTART_ON = [BACKEND / "poetry.lock", BACKEND / ".env", *SELF.glob("*.py")]

LLM_KEYS = (
    "CLAUDE_API_KEY",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    # Read by the providers' own SDKs when they are given no key.
    "ANTHROPIC_API_KEY",
    "GOOGLE_API_KEY",
)
"""Blanked for every run, whatever `.env` or the shell says: a test never
spends money or waits on a model."""


class WrongDatabase(RuntimeError):
    """The database a run would reset is not this checkout's dev database."""


def log(*parts: Any) -> None:
    print(f"[{time.strftime('%H:%M:%S')} {os.getpid()}]", *parts, flush=True)


def pin_environment(environ: MutableMapping[str, str]) -> None:
    """Fix what every run sees, before the app (and its `load_dotenv`) is imported.

    Forced: `DB_NAME=quicktest`, `ENVIRONMENT=test`, and every key in
    `LLM_KEYS` set to "". Defaulted, so the shell that starts the server can
    set them on purpose: `BLOB_S3_BUCKET` empty (blobs go to `backend/blobs/`)
    and a made-up `HOCUSPOCUS_SECRET`. Raises `WrongDatabase` without `DB_HOST` and
    `QUICKTEST_DB_SYSTEM_ID`, which the client takes from `db-env.sh`: with
    no `DB_HOST`, `.env`'s would be used, and that is not this checkout's.
    """
    for variable in ("DB_HOST", "QUICKTEST_DB_SYSTEM_ID"):
        if not environ.get(variable):
            raise WrongDatabase(
                f"{variable} is not set: start the server with backend/cli/quicktest.sh"
            )
    environ["DB_NAME"] = DB_NAME
    environ["ENVIRONMENT"] = "test"
    for key in LLM_KEYS:
        environ[key] = ""
    environ.setdefault("BLOB_S3_BUCKET", "")
    environ.setdefault("HOCUSPOCUS_SECRET", "only-for-tests")


def is_project_file(path: str | None) -> bool:
    if not path:
        return False
    return (
        path.startswith(str(BACKEND) + os.sep) and f"{os.sep}.venv{os.sep}" not in path
    )


# ── files ─────────────────────────────────────────────────────────────────────

SKIPPED_DIRS = {"__pycache__", "__tests__", "node_modules", "quicktest", "blobs"}
"""Not walked for changes: tests (a RUN imports them fresh, so editing one
needs no new WARM), this package (a change to it restarts BASE), and the blob
store runs write to."""


def project_sources(root: str = str(BACKEND)) -> dict[str, int]:
    """Every `.py` the app could import, with its mtime.

    Files under `__tests__/` are left out: a RUN imports them fresh, so editing
    a test needs no new WARM. (`conftest.py` is not under `__tests__/`.)
    """
    mtimes: dict[str, int] = {}
    stack = [root]
    while stack:
        with os.scandir(stack.pop()) as entries:
            for entry in entries:
                name = entry.name
                if entry.is_dir(follow_symlinks=False):
                    if name.startswith(".") or name in SKIPPED_DIRS:
                        continue
                    stack.append(entry.path)
                elif name.endswith(".py"):
                    try:
                        mtimes[entry.path] = entry.stat().st_mtime_ns
                    except FileNotFoundError:
                        pass
    return mtimes


def mtimes(paths: list[Any]) -> dict[str, int]:
    out = {}
    for path in paths:
        try:
            out[str(path)] = os.stat(path).st_mtime_ns
        except FileNotFoundError:
            out[str(path)] = -1
    return out


# ── RUN ───────────────────────────────────────────────────────────────────────


def run(conn: socket.socket, request: dict[str, Any], import_error: str | None) -> None:
    """In a process forked from WARM. Never returns."""
    code = 3
    try:
        os.setpgid(0, 0)
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, signal.SIG_DFL)
        lock = threading.Lock()

        def send(event: dict[str, Any]) -> None:
            data = (json.dumps(event, default=str) + "\n").encode()
            with lock:
                try:
                    conn.sendall(data)
                except OSError:
                    os._exit(1)  # the client is gone; nobody to report to

        def refuse(text: str, code: int) -> NoReturn:
            send({"event": "output", "text": text})
            send({"event": "exit", "code": code})
            os._exit(0)

        if import_error is not None:
            refuse(
                "The app failed to import, so no test can run:\n\n" + import_error, 4
            )

        try:
            reset_database()
        except Exception as error:
            refuse(f"quicktest: could not reset the test database: {error}\n", 3)

        if request.get("debug"):
            # Before fd 1/2 become the pipe below: the adapter debugpy starts is
            # a process of its own, and its output belongs in the log, not in
            # the run's.
            # NOT A DEPENDENCY: debugpy is in the venv only for whoever
            # debugs, or comes from the editor extension's own copy below.
            try:
                import debugpy  # pyright: ignore[reportMissingImports]
            except ImportError:
                where = request.get("debugpy_path")
                if not where:
                    refuse(
                        "quicktest: --debug needs debugpy, and backend/.venv has none. "
                        "Install it there (backend/.venv/bin/pip install debugpy), or debug "
                        "from the editor extension, which brings its own.\n",
                        3,
                    )
                sys.path.insert(0, where)
                import debugpy  # pyright: ignore[reportMissingImports]

            host, port = debugpy.listen(("127.0.0.1", 0))
            send({"event": "debugging", "host": host, "port": port})
            send(
                {
                    "event": "output",
                    "text": f"quicktest: waiting for a debugger to attach on {host}:{port}\n",
                }
            )
            debugpy.wait_for_client()

        # Everything written to fd 1/2 -- pytest's report, and output from
        # tests run with -s -- goes back to the client as it is written.
        read_end, write_end = os.pipe()
        os.dup2(write_end, 1)
        os.dup2(write_end, 2)
        os.close(write_end)

        def pump() -> None:
            with os.fdopen(read_end, "rb", buffering=0) as stream:
                while chunk := stream.read(65536):
                    send({"event": "output", "text": chunk.decode("utf-8", "replace")})

        pump_thread = threading.Thread(target=pump, daemon=True)
        pump_thread.start()

        import pytest

        from quicktest.plugin import Reporter

        user_args: list[str] = request.get("args", [])
        # `print` shows as it happens, and is still captured per test: tee-sys
        # passes Python's writes through as well as capturing them. Left alone
        # when the run asks for its own capture mode (`-s`, `--capture=...`).
        capture = (
            []
            if any(a == "-s" or a.startswith("--capture") for a in user_args)
            else ["--capture=tee-sys"]
        )
        args = [
            *user_args,
            *capture,
            "-p", "no:cacheprovider",
            "-p", "no:sugar",
            # Plugins like faker were imported before pytest was, which is the
            # point; pytest warns that it cannot rewrite their asserts.
            "-W", "ignore::pytest.PytestAssertRewriteWarning",
        ]  # fmt: skip
        code = int(pytest.main(args, plugins=[Reporter(send)]))

        sys.stdout.flush()
        sys.stderr.flush()
        os.close(1)
        os.close(2)
        pump_thread.join(timeout=5)
        send({"event": "exit", "code": code})
    except BaseException:
        try:
            os.write(2, traceback.format_exc().encode())
        except OSError:
            pass
    finally:
        os._exit(0)


def reset_database(name: str = DB_NAME, system_id: str | None = None) -> None:
    """Drop and recreate the database `name`, empty: the tests create what they use.

    Only on the Postgres whose system identifier is `system_id` (by default
    `QUICKTEST_DB_SYSTEM_ID`, read off this checkout's container by
    `db-env.sh`): anywhere else it raises `WrongDatabase` and drops nothing.
    With FORCE, because a RUN killed mid-test can leave a connection behind.
    """
    import asyncio

    import asyncpg

    from database.config import ConfigFromEnvironment

    expected_id = (
        system_id
        if system_id is not None
        else os.environ.get("QUICKTEST_DB_SYSTEM_ID", "")
    )
    config = ConfigFromEnvironment()
    host, _, port = config.DB_HOST.partition(":")

    async def reset() -> None:
        connection = await asyncpg.connect(
            host=host,
            port=int(port or 5432),
            user=config.DB_USER,
            password=config.DB_PASSWORD,
            database="postgres",
        )
        try:
            actual_id = str(
                await connection.fetchval(
                    "SELECT system_identifier FROM pg_control_system()"
                )
            )
            if not expected_id or actual_id != expected_id:
                raise WrongDatabase(
                    f"{config.DB_HOST} is Postgres {actual_id}, not this checkout's dev database "
                    f"({expected_id or 'unknown'}); nothing was dropped"
                )
            await connection.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
            await connection.execute(f'CREATE DATABASE "{name}"')
        finally:
            await connection.close()

    asyncio.run(reset())


# ── WARM ──────────────────────────────────────────────────────────────────────


def warm(control: socket.socket) -> None:
    """In a process forked from BASE. Never returns."""
    import_error = None
    try:
        import pytest  # noqa: F401  (and its plugins, through conftest)

        import conftest  # noqa: F401
        import main  # noqa: F401
    except BaseException:
        import_error = traceback.format_exc()
        log("WARM: the app failed to import\n" + import_error)

    if import_error is None and not THIRD_PARTY.exists():
        third_party = [
            name
            for name, module in list(sys.modules.items())
            if name != "__main__"
            and not is_project_file(getattr(module, "__file__", None))
        ]
        THIRD_PARTY.write_text(json.dumps(third_party))
        log(f"WARM: recorded {len(third_party)} third-party modules for the next BASE")

    freeze()
    control.send(
        json.dumps({"ready": True, "error": import_error is not None}).encode()
    )
    log(
        "WARM: ready"
        if import_error is None
        else "WARM: ready (broken: every run reports the import error)"
    )

    while True:
        message, fds, _, _ = socket.recv_fds(control, 1 << 20, 1)
        if not message or message == b"retire":
            os._exit(0)
        conn = socket.socket(fileno=fds[0])
        request = json.loads(message)
        start_time = time.monotonic()
        pid = os.fork()
        if pid == 0:
            control.close()
            run(conn, request, import_error)
        outcome = supervise(pid, conn)
        conn.close()
        log(
            f"WARM: {' '.join(request.get('args', [])) or '(all)'} -> {outcome} in {time.monotonic() - start_time:.2f}s"
        )
        control.send(b'{"done": true}')


def supervise(pid: int, conn: socket.socket) -> str:
    """Wait for a RUN, killing it if its client hangs up first."""
    pidfd = os.pidfd_open(pid)
    poller = selectors.DefaultSelector()
    poller.register(pidfd, selectors.EVENT_READ)
    poller.register(conn, selectors.EVENT_READ)
    was_canceled = False
    try:
        while True:
            for key, _ in poller.select():
                if key.fd == pidfd:
                    os.waitpid(pid, 0)
                    return "canceled" if was_canceled else "done"
                if not was_canceled:
                    try:
                        client_gone = (
                            conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
                        )
                    except BlockingIOError:
                        client_gone = False
                    except OSError:
                        client_gone = True
                    if client_gone:
                        poller.unregister(conn)
                        # A client hangs up as soon as it has the `exit`
                        # event, which is a moment before the RUN is gone;
                        # only one still going after that was canceled.
                        exit_watch = selectors.DefaultSelector()
                        exit_watch.register(pidfd, selectors.EVENT_READ)
                        if not exit_watch.select(timeout=0.3):
                            was_canceled = True
                            try:
                                os.killpg(pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                        exit_watch.close()
    finally:
        poller.close()
        os.close(pidfd)


# ── BASE ──────────────────────────────────────────────────────────────────────


class Warm:
    def __init__(self, handles: list[Any]) -> None:
        """`handles`: what BASE holds that the fork must let go of -- the
        listening socket, the lock, and any client connection still waiting,
        whose copy here would keep that client from ever seeing it close."""
        self.control, child_end = socket.socketpair(
            socket.AF_UNIX, socket.SOCK_SEQPACKET
        )
        self.pid = os.fork()
        if self.pid == 0:
            self.control.close()
            for handle in handles:
                handle.close()
            warm(child_end)
        child_end.close()
        self.ready = False
        self.busy = False
        self.retiring = False
        self.forked_at = time.monotonic()

    def retire(self) -> None:
        if not self.retiring:
            self.retiring = True
            try:
                self.control.send(b"retire")
            except OSError:
                pass


def preimport(names: list[str]) -> None:
    start_time = time.monotonic()
    import_count = 0
    for name in names:
        if name in sys.modules:
            continue
        try:
            importlib.import_module(name)
            import_count += 1
        except BaseException:
            pass
    threads = [
        t.name for t in threading.enumerate() if t is not threading.main_thread()
    ]
    if threads:
        log(
            f"BASE: WARNING, pre-importing started threads {threads}; forking after this is unsafe"
        )
    freeze()
    log(f"BASE: pre-imported {import_count} modules in {time.monotonic() - start_time:.2f}s")


def freeze() -> None:
    """Move everything imported so far out of the garbage collector's sight.

    pytest runs `gc.collect()` several times a session (its unraisable-
    exception plugin), and with the app imported each one walks millions of
    objects that will never be garbage. Frozen objects are skipped -- and, not
    being touched by the collector, stay shared with the forks instead of
    being copied into each.
    """
    import gc

    gc.collect()
    gc.freeze()


def serve() -> None:
    RUNTIME.mkdir(parents=True, exist_ok=True)
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("BASE: another server holds the lock; exiting")
        return

    try:
        pin_environment(os.environ)
    except WrongDatabase as error:
        log(f"BASE: {error}")
        return
    os.chdir(BACKEND)
    sys.path.insert(0, str(BACKEND))
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    database = os.environ.get("QUICKTEST_DB_CONTAINER") or os.environ["DB_HOST"]

    SOCKET.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(SOCKET))
    listener.listen(64)
    listener.setblocking(False)
    log(
        f"BASE: listening on {SOCKET} (backend {BACKEND}, database {DB_NAME!r} in {database})"
    )

    restart_baseline = mtimes(RESTART_ON)
    if THIRD_PARTY.exists():
        preimport(json.loads(THIRD_PARTY.read_text()))

    selector = selectors.DefaultSelector()
    selector.register(listener, selectors.EVENT_READ, "listener")
    pending: deque[tuple[socket.socket, bytes]] = deque()
    partial_lines: dict[socket.socket, bytes] = {}
    warms: list[Warm] = []
    sources = project_sources()
    last_poll = last_activity = time.monotonic()
    stopping = False

    def spawn_warm() -> None:
        w = Warm(
            [
                listener,
                lock,
                selector,
                *partial_lines,
                *(conn for conn, _ in pending),
                *(x.control for x in warms),
            ]
        )
        selector.register(w.control, selectors.EVENT_READ, w)
        warms.append(w)

    def current() -> Warm | None:
        live = [w for w in warms if not w.retiring]
        return live[-1] if live else None

    def dispatch() -> None:
        # One run at a time across every WARM: they share the database.
        if any(w.busy for w in warms):
            return
        w = current()
        if w is None or not w.ready or not pending:
            return
        conn, line = pending.popleft()
        try:
            socket.send_fds(w.control, [line], [conn.fileno()])
            w.busy = True
        except OSError as error:
            log(f"BASE: could not hand a run to WARM {w.pid}: {error}")
        conn.close()

    def reply(conn: socket.socket, event: dict[str, Any]) -> None:
        try:
            conn.setblocking(True)
            conn.sendall((json.dumps(event) + "\n").encode())
        except OSError:
            pass
        conn.close()

    spawn_warm()

    while True:
        for key, _ in selector.select(timeout=POLL_SECONDS):
            if key.data == "listener":
                try:
                    conn, _ = listener.accept()
                except BlockingIOError:
                    continue
                conn.setblocking(False)
                partial_lines[conn] = b""
                selector.register(conn, selectors.EVENT_READ, "client")
                last_activity = time.monotonic()
            elif key.data == "client":
                # Only accepted connections are registered as clients.
                conn = cast(socket.socket, key.fileobj)
                try:
                    chunk = conn.recv(65536)
                except BlockingIOError:
                    continue
                except OSError:
                    chunk = b""
                if not chunk:
                    selector.unregister(conn)
                    partial_lines.pop(conn, None)
                    conn.close()
                    continue
                partial_lines[conn] += chunk
                if b"\n" not in partial_lines[conn]:
                    continue
                selector.unregister(conn)
                line = partial_lines.pop(conn).split(b"\n", 1)[0]
                request = json.loads(line)
                command = request.get("command")
                if command == "status":
                    warm_now = current()
                    reply(
                        conn,
                        {
                            "event": "status",
                            "pid": os.getpid(),
                            "backend": str(BACKEND),
                            "database": f"{DB_NAME} in {database}",
                            "warm": (
                                None
                                if warm_now is None
                                else ("ready" if warm_now.ready else "warming")
                            ),
                            "busy": any(x.busy for x in warms),
                            "queued": len(pending),
                        },
                    )
                elif command == "stop":
                    reply(conn, {"event": "stopped"})
                    stopping = True
                else:
                    conn.setblocking(True)
                    pending.append((conn, line))
                    # Look for changes NOW, before this run is handed out:
                    # a file saved a moment ago is otherwise up to a poll
                    # away, and the run would test the code before the save.
                    last_poll = 0.0
            else:
                w: Warm = key.data
                try:
                    message = w.control.recv(1 << 16)
                except OSError:
                    message = b""
                if not message:
                    selector.unregister(w.control)
                    w.control.close()
                    os.waitpid(w.pid, 0)
                    warms.remove(w)
                    if not w.retiring:
                        log(f"BASE: WARM {w.pid} died; forking another")
                        if not stopping:
                            spawn_warm()
                    continue
                event = json.loads(message)
                if event.get("ready"):
                    w.ready = True
                    log(
                        f"BASE: WARM {w.pid} warmed in {time.monotonic() - w.forked_at:.2f}s"
                    )
                if event.get("done"):
                    w.busy = False
                    last_activity = time.monotonic()

        now = time.monotonic()
        if now - last_poll >= POLL_SECONDS:
            last_poll = now
            latest = project_sources()
            if latest != sources:
                differences = sorted(set(latest.items()) ^ set(sources.items()))
                sources = latest
                log(
                    f"BASE: {os.path.relpath(differences[0][0], BACKEND)} changed; re-warming"
                )
                for w in warms:
                    w.retire()
                spawn_warm()
            if mtimes(RESTART_ON) != restart_baseline:
                log(
                    "BASE: poetry.lock, .env or the server itself changed; exiting so the next run starts fresh"
                )
                stopping = True
            if now - last_activity > IDLE_SECONDS and not pending:
                log("BASE: idle for an hour; exiting")
                stopping = True

        dispatch()

        if stopping and not any(w.busy for w in warms) and not pending:
            for w in warms:
                w.retire()
            SOCKET.unlink(missing_ok=True)
            log("BASE: stopped")
            return


if __name__ == "__main__":
    serve()
