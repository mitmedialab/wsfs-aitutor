"""What the editor is told about each test: the events `quicktest.plugin` sends.

One pytest session, in a process of its own and over test files written for
the occasion, so its outcomes are the plugin's and not this run's.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from typing import Any

import pytest

from quicktest.paths import BACKEND

CASES = """
import pytest

@pytest.fixture
def breaks_on_teardown():
    yield
    raise RuntimeError("teardown broke")

def test_passes():
    print("said while passing")

def test_fails():
    x = 1
    assert x == 2

def test_teardown_fails(breaks_on_teardown):
    pass

def test_fails_and_teardown_fails(breaks_on_teardown):
    assert False, "the call broke"

def test_fails_in_a_library():
    import json
    json.loads("not json")

@pytest.mark.skip(reason="not today")
def test_skipped():
    pass

@pytest.mark.parametrize("n", [1, 2])
def test_cases(n):
    assert n == 1
"""

BROKEN = '''
"""A module that does not import."""
import a_module_that_does_not_exist
'''

RUN = """
import json, sys
import pytest
from quicktest.plugin import Reporter

events = []
pytest.main([sys.argv[1], "-q", "-p", "no:cacheprovider", "-p", "no:sugar", "--continue-on-collection-errors"], plugins=[Reporter(events.append)])
print("EVENTS " + json.dumps(events))
"""


@pytest.fixture(scope="module")
def events(tmp_path_factory: pytest.TempPathFactory) -> dict[str, dict[str, Any]]:
    """Each `test` event of the session, by node id."""
    where = tmp_path_factory.mktemp("plugin")
    (where / "test_cases.py").write_text(textwrap.dedent(CASES))
    (where / "test_broken.py").write_text(textwrap.dedent(BROKEN))
    process = subprocess.run(
        [sys.executable, "-c", RUN, str(where)],
        cwd=where,
        env={**os.environ, "PYTHONPATH": str(BACKEND)},
        capture_output=True,
        text=True,
        timeout=60,
    )
    line = next(l for l in process.stdout.splitlines() if l.startswith("EVENTS "))
    reported_events = json.loads(line.removeprefix("EVENTS "))
    return {e["nodeid"]: e for e in reported_events if e["event"] == "test"}


def test_a_passing_test_is_reported_with_what_it_printed(events):
    report = events["test_cases.py::test_passes"]
    assert report["outcome"] == "passed"
    assert "Captured stdout call" in report["output"]
    assert "said while passing" in report["output"]


def test_a_failure_points_at_the_line_in_the_test_that_failed(events):
    report = events["test_cases.py::test_fails"]
    assert report["outcome"] == "failed"
    assert report["location"]["line"] == 14
    assert "assert 1 == 2" in report["message"]


def test_a_failure_deep_in_a_library_points_at_the_test_line_that_led_there(events):
    report = events["test_cases.py::test_fails_in_a_library"]
    assert report["location"]["path"].endswith("test_cases.py")
    assert report["location"]["line"] == 24


def test_a_teardown_that_raises_after_a_passing_call_is_an_error(events):
    """As pytest's own summary counts it, and one event, not two."""
    report = events["test_cases.py::test_teardown_fails"]
    assert report["outcome"] == "error"
    assert "teardown broke" in report["message"]


def test_the_calls_failure_outranks_a_teardown_error(events):
    report = events["test_cases.py::test_fails_and_teardown_fails"]
    assert report["outcome"] == "failed"
    assert "the call broke" in report["message"]


def test_a_skip_says_why(events):
    report = events["test_cases.py::test_skipped"]
    assert report["outcome"] == "skipped"
    assert "not today" in report["message"]


def test_each_parametrized_case_is_reported_on_its_own(events):
    assert events["test_cases.py::test_cases[1]"]["outcome"] == "passed"
    assert events["test_cases.py::test_cases[2]"]["outcome"] == "failed"


def test_a_module_that_does_not_import_is_an_error_at_its_bad_line(events):
    """Keyed by the module's node id, so the editor marks every test in it."""
    report = events["test_broken.py"]
    assert report["outcome"] == "error"
    assert report["location"]["line"] == 3
    assert "a_module_that_does_not_exist" in report["message"]
