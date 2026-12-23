"""How the backend logs: one format, for its own lines, uvicorn's and every
library's, and one line for each request.

    2026-12-23T07:16:02Z ERROR 8d5c0a1e llms.tutor.tutor: ...

The third word is the REQUEST ID: Caddy makes one for each request, logs it
(`request_id`), and passes it on as `X-Request-Id`. Work a request leaves
running, such as an answer being written, logs under the same one. `-` is
work no request started.

NOTHING ABOUT ANYBODY goes into a line but the ids the app gives people: no
names or emails, nothing anybody typed, and no query string, since those carry
sign-in codes and stream tokens. (`routes/agent_login.py` names, on purpose,
the account an AI agent signs in as.)

Lines go to the server's own output and, with `LOG_FILE` set, to that file:
Docker deletes a container's output with the container, which is at every
deploy (`docker/prod.compose.yml`).
"""

from __future__ import annotations

import logging
import logging.config
import os
import re
import time
from contextvars import ContextVar
from typing import final
from uuid import uuid4

REQUEST_ID: ContextVar[str] = ContextVar("request_id", default="-")

_GIVEN = re.compile(r"[0-9A-Za-z-]{8,64}")
"""A request id from outside is written into the log, so only one that can
be nothing else is taken."""

_UNLOGGED_WHEN_WELL = ("/healthz", "/readyz", "/_app/")
"""What these paths begin is logged only when it fails: checks asked every ten
seconds, and the hundreds of files of one page load, which Caddy logs."""

_EMAIL = re.compile(r"[\w.%+-]+@[\w-]+(\.[\w-]+)+")

_ROW = re.compile(
    r"Failing row contains \(.*?(?=\n\[SQL: |\n+(?:The above exception|During handling of the above)|\nTraceback |\Z)", re.DOTALL
)
"""What Postgres says of a row that breaks a check or lacks a value: the first
64 characters of every column, a question's or an answer's words among them,
which may hold lines and brackets of their own. So all that is said after it,
up to where an error's own text ends."""

_log = logging.getLogger(__name__)


@final
class _WithRequestID(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = REQUEST_ID.get()
        return True


@final
class _Line(logging.Formatter):
    """Postgres quotes the row in some of its errors: in `Key (email)=(...)
    already exists`, so a traceback has its emails blanked, and whole, so no
    line has that (`_ROW`)."""

    converter = time.gmtime

    def __init__(self) -> None:
        super().__init__(
            "%(asctime)sZ %(levelname)s %(request_id)s %(name)s: %(message)s", "%Y-%m-%dT%H:%M:%S"
        )

    def formatException(self, ei) -> str:  # pyright: ignore[reportMissingParameterType]
        return _EMAIL.sub("<email>", super().formatException(ei))

    def format(self, record: logging.LogRecord) -> str:
        return _ROW.sub("Failing row contains (<not logged>)", super().format(record))


def configure_logging(file: str | None = None) -> None:
    """Take over the root logger, and uvicorn's. `file`: a file to log to as
    well, rolled at 50 MB, ten kept; by default the one `LOG_FILE` names."""
    file = file or os.getenv("LOG_FILE")
    handlers: dict[str, dict[str, object]] = {
        "console": {"class": "logging.StreamHandler"},
    }
    if file:
        os.makedirs(os.path.dirname(os.path.abspath(file)), exist_ok=True)
        handlers["file"] = {
            "class": "logging.handlers.RotatingFileHandler",
            "filename": file,
            "maxBytes": 50 * 2**20,
            "backupCount": 9,
            "encoding": "utf-8",
        }
    logging.config.dictConfig(
        {
            "version": 1,
            "disable_existing_loggers": False,
            "filters": {"request": {"()": _WithRequestID}},
            "formatters": {"line": {"()": _Line}},
            "handlers": {
                name: {**handler, "formatter": "line", "filters": ["request"]}
                for name, handler in handlers.items()
            },
            "root": {"level": "INFO", "handlers": list(handlers)},
            "loggers": {
                "uvicorn": {"level": "INFO", "handlers": [], "propagate": True},
                # `RequestLog` below writes a request's line.
                "uvicorn.access": {"level": "WARNING", "handlers": [], "propagate": True},
                # One line for each request they send, with its whole URL.
                "httpx": {"level": "WARNING"},
                "httpcore": {"level": "WARNING"},
            },
        }
    )
    # A line that can't be written (a full disk) is dropped, not answered with
    # a traceback into the same disk.
    logging.raiseExceptions = False


@final
class RequestLog:
    """Give each request its id, and log it once it is over: what was asked,
    without its query string, what was answered, and how long that took.

    Added last in `main.py`, so that it is around everything else: every line
    logged under it carries the id. Plain ASGI, as `CrossOriginIsolationHeaders`
    is. The id is left set: the server runs each request in a task of its own.
    """

    def __init__(self, app):  # pyright: ignore[reportMissingParameterType]
        self.app = app

    async def __call__(self, scope, receive, send):  # pyright: ignore[reportMissingParameterType]
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        given = next((v.decode("latin-1") for k, v in scope["headers"] if k == b"x-request-id"), "")
        _ = REQUEST_ID.set(given if _GIVEN.fullmatch(given) else uuid4().hex)
        started_at = time.perf_counter()
        # What `ServerErrorMiddleware`, outside this, answers for an exception.
        status = 500

        async def noting_status(message):  # pyright: ignore[reportMissingParameterType]
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, noting_status)
        finally:
            if status >= 400 or not scope["path"].startswith(_UNLOGGED_WHEN_WELL):
                _log.info(
                    "%s %r %d %.0f ms",
                    scope["method"],
                    scope["path"],
                    status,
                    (time.perf_counter() - started_at) * 1000,
                )
