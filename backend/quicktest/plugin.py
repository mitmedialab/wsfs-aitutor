"""The pytest plugin a warm run loads: reports each test as a JSON event.

One event per test, sent once its teardown has run, with the phases folded
together: a test whose call passed but whose teardown raised is an error, the
way pytest's own summary counts it. Collection failures (a test module that
does not import) are events too, keyed by the module's node id, so a syntax
error in a test file is reported at the file rather than as a run that found
nothing. See `__tests__/plugin.py`.
"""

from __future__ import annotations

import os
import re
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from _pytest.reports import CollectReport, TestReport

Send = Callable[[dict[str, Any]], None]


def _location(report: "TestReport | CollectReport") -> dict[str, Any] | None:
    """Where it went wrong, preferring a line in the test's own file.

    The crash line is often deep in a library; the line in the test file that
    led there is what an editor should point at.
    """
    longrepr = report.longrepr
    crash = getattr(longrepr, "reprcrash", None)
    test_file = os.path.abspath(report.fspath) if report.fspath else None
    entries = getattr(getattr(longrepr, "reprtraceback", None), "reprentries", [])
    for entry in reversed(entries):
        loc = getattr(entry, "reprfileloc", None)
        if loc is not None and test_file and os.path.abspath(loc.path) == test_file:
            return {"path": test_file, "line": loc.lineno, "message": loc.message}
    if crash is not None:
        return {
            "path": os.path.abspath(crash.path),
            "line": crash.lineno,
            "message": crash.message,
        }
    # A module that failed to import is reported as text: take the deepest
    # `path:line: in ...` that is in the module itself.
    if test_file:
        line_number = None
        for path, line in _TRACEBACK_LINE.findall(report.longreprtext):
            if os.path.abspath(path) == test_file:
                line_number = int(line)
        if line_number is not None:
            return {"path": test_file, "line": line_number, "message": _message(report)}
    return None


_TRACEBACK_LINE = re.compile(r"^(\S+\.py):(\d+): in ", re.M)
_ERROR_LINE = re.compile(r"^E\s+(.*)$", re.M)


def _message(report: "TestReport | CollectReport") -> str:
    crash = getattr(report.longrepr, "reprcrash", None)
    if crash is not None:
        return crash.message
    errors = _ERROR_LINE.findall(report.longreprtext)
    if errors:
        return errors[-1]
    if isinstance(report.longrepr, tuple):  # a skip: (path, line, reason)
        return str(report.longrepr[2])
    return str(report.longrepr or "")


class Reporter:
    """Sends `started` as each test begins, and one `test` event once it is
    over: its outcome (`passed`, `failed`, `error` or `skipped`), duration,
    message, traceback, the `location` an editor should show, and what it
    printed and logged."""

    def __init__(self, send: Send) -> None:
        self.send = send
        self.tests: dict[str, dict[str, Any]] = {}

    def pytest_runtest_logstart(self, nodeid: str, location: Any) -> None:
        self.send({"event": "started", "nodeid": nodeid})

    def pytest_runtest_logreport(self, report: "TestReport") -> None:
        test = self.tests.setdefault(
            report.nodeid, {"outcome": "passed", "duration": 0.0, "output": ""}
        )
        test["duration"] += report.duration
        # Labelled, as pytest labels them ("Captured stdout call", "Captured
        # log setup", ...): output from a fixture's setup is not the test's.
        for name, content in report.sections:
            block = f"----- {name} -----\n{content.rstrip()}\n"
            if content.strip() and block not in test["output"]:
                test["output"] += block
        if report.when == "call" or report.outcome != "passed":
            if report.outcome == "failed":
                failed_as = "failed" if report.when == "call" else "error"
                if (
                    test["outcome"] != "failed"
                ):  # the call's failure outranks teardown's
                    test["outcome"] = failed_as
                    test["message"] = _message(report)
                    test["longrepr"] = report.longreprtext
                    test["location"] = _location(report)
            elif report.outcome == "skipped" and test["outcome"] == "passed":
                test["outcome"] = "skipped"
                test["message"] = _message(report)
        if report.when == "teardown":
            self.send(
                {
                    "event": "test",
                    "nodeid": report.nodeid,
                    **self.tests.pop(report.nodeid),
                }
            )

    def pytest_collectreport(self, report: "CollectReport") -> None:
        if report.failed:
            self.send(
                {
                    "event": "test",
                    "nodeid": report.nodeid,
                    "outcome": "error",
                    "duration": 0.0,
                    "output": "",
                    "message": _message(report),
                    "longrepr": report.longreprtext,
                    "location": _location(report),
                }
            )
