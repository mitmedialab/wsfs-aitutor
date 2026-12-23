"""What a line of the log says, and what it never does (`utils/logs.py`)."""

import logging
import re
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from conftest import TestSession
from utils.logs import RequestLog, configure_logging


@pytest.fixture
def log_file(tmp_path: Path) -> Iterator[Path]:
    """The log as production writes it; pytest's own handlers put back after."""
    root = logging.getLogger()
    handlers, level, raises = root.handlers[:], root.level, logging.raiseExceptions
    path = tmp_path / "logs" / "backend.log"
    configure_logging(str(path))
    yield path
    for handler in root.handlers:
        handler.close()
    root.handlers, logging.raiseExceptions = handlers, raises
    root.setLevel(level)


def _app() -> FastAPI:
    app = FastAPI()

    @app.get("/things/{thing}")
    async def read(thing: str):  # pyright: ignore[reportUnusedFunction]
        logging.getLogger("routes.lti").info("something the app says")
        if thing == "broken":
            raise RuntimeError("Key (email)=(somebody@example.edu) already exists")
        return thing

    @app.get("/healthz")
    async def health():  # pyright: ignore[reportUnusedFunction]
        return "ok"

    app.add_middleware(RequestLog)
    return app


async def _get(url: str, **headers: str) -> httpx.Response:
    transport = httpx.ASGITransport(_app(), raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get(url, headers={k.replace("_", "-"): v for k, v in headers.items()})


async def test_every_line_of_a_request_has_its_time_and_its_id(log_file: Path):
    _ = await _get("/things/one", x_request_id="0a1b2c3d-0000")
    said, asked = log_file.read_text().splitlines()
    moment = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"
    assert re.fullmatch(moment + r" INFO 0a1b2c3d-0000 routes\.lti: something the app says", said)
    assert re.fullmatch(moment + r" INFO 0a1b2c3d-0000 utils\.logs: GET '/things/one' 200 \d+ ms", asked)


async def test_a_request_id_from_outside_cannot_write_a_line_of_its_own(log_file: Path):
    _ = await _get("/things/one", x_request_id="x ERROR forged: line")
    lines = log_file.read_text().splitlines()
    assert "forged" not in "".join(lines)
    assert re.search(r"INFO [0-9a-f]{32} routes", lines[0])


async def test_what_follows_the_question_mark_is_never_logged(log_file: Path):
    _ = await _get("/things/one?code=a-sign-in-code&token=a-stream-token")
    assert "a-sign-in-code" not in log_file.read_text() and "a-stream-token" not in log_file.read_text()


async def test_a_failure_is_logged_with_its_status_and_a_health_check_is_not(log_file: Path):
    _ = await _get("/healthz")
    assert log_file.read_text() == ""
    assert (await _get("/things/broken")).status_code == 500
    assert "GET '/things/broken' 500" in log_file.read_text()


async def test_a_traceback_is_kept_without_the_emails_in_it(log_file: Path):
    try:
        raise RuntimeError("Key (email)=(somebody@example.edu) already exists")
    except RuntimeError:
        logging.getLogger("uvicorn.error").exception("Exception in ASGI application")
    logged = log_file.read_text()
    assert "Traceback" in logged and "Key (email)=(<email>) already exists" in logged


async def test_a_failed_statement_is_not_logged_with_its_values(test_session: TestSession):
    with pytest.raises(Exception) as failed:
        _ = await test_session.exec(text("SELECT :written / 0, no_such_column").bindparams(written="what a student wrote"))  # type: ignore[call-overload]
    assert "no_such_column" in str(failed.value) and "what a student wrote" not in str(failed.value)


async def test_a_row_postgres_refused_is_not_quoted(log_file: Path, test_session: TestSession):
    """Neither by a line that says why something failed nor by its traceback."""
    words = "what I asked (it).\nin two lines"
    _ = await test_session.exec(text("CREATE TEMP TABLE said (words text, how text CONSTRAINT known CHECK (how = 'whole'))"))  # pyright: ignore[reportCallIssue, reportArgumentType]
    try:
        _ = await test_session.exec(text("INSERT INTO said VALUES (:words, 'half')").bindparams(words=words))  # pyright: ignore[reportCallIssue, reportArgumentType]
    except DBAPIError as reason:
        logging.getLogger("one").error("It was not kept: %s", reason.orig)
        logging.getLogger("two").exception("It was not kept")
    await test_session.rollback()
    logged = log_file.read_text()
    assert logged.count("Failing row contains (<not logged>)") >= 2 and 'constraint "known"' in logged
    assert "what I asked" not in logged and "in two lines" not in logged
    assert "INSERT INTO said" in logged
