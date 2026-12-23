"""Who may store a file's bytes, and how many in a day (`routes/storing.py`).

- a reader stores what goes with their question and what their run made, and
  not a picture pasted on a board they can't change;
- there is a limit to what one person stores in a day, and one to what all the
  guests of a workspace do, and passing it is said in words;
- bytes the server has already, and bytes that never arrived, count for
  nothing;
- a day later there is room again, and 0 is no limit.
"""

from __future__ import annotations

import dataclasses
import hashlib
import os
from datetime import timedelta
from pathlib import Path

import pytest

from conftest import TestClient, TestSession
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from routes import storing
from routes.__tests__.filesystems import someone
from routes.__tests__.guest_links import a_guest, a_session, browser, made
from utils.time import now
from wsfs import backend as wsfs_backend
from wsfs.blobs import FilesystemBlobs

__all__ = ["browser"]

KB = 1024


@pytest.fixture(autouse=True)
def one_megabyte_a_day(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """1 MB a day for everybody and none of it used, files of 2 MB at most,
    and a blob store of the test's own."""
    from main import app

    monkeypatch.setenv("DAILY_UPLOAD_MB", "1")
    monkeypatch.setenv("DAILY_UPLOAD_MB_GUESTS", "1")
    monkeypatch.setattr(storing, "tally", storing.Tally())
    own = dataclasses.replace(
        wsfs_backend.get_backend(), blobs=FilesystemBlobs(tmp_path), max_blob_bytes=2 * storing.MB
    )
    monkeypatch.setitem(app.dependency_overrides, wsfs_backend.backend_dependency, lambda: own)


async def put(client: TestClient, header, workspace: Workspace, size: int, *, purpose: str | None = None, digest=""):
    """Store `size` new bytes as a file's, or as the workspace's for `purpose`."""
    data = os.urandom(size)
    digest = digest or hashlib.sha256(data).hexdigest()
    where = f"blobs/{digest}" if purpose is None else f"assets/{digest}?purpose={purpose}"
    return await client.put(f"/wsfs/workspaces/{workspace.id}/{where}", headers=header, content=data)


async def a_reader(session: TestSession, workspace: Workspace, course):
    """A classmate in a workspace its owner made read-only for others."""
    reader, header = await someone(session, (course, "student"))
    await WorkspaceSubscription(user_id=reader.id, workspace_id=workspace.id).create(session)
    workspace.force_readonly_for_others = True
    session.add(workspace)
    await session.commit()
    await session.refresh(workspace)
    return header


async def test_a_reader_stores_what_a_question_or_a_run_needs(browser: TestClient, test_session: TestSession):
    setup = await a_session(test_session)
    reader = await a_reader(test_session, setup.work, setup.course)

    answers = {
        purpose: (await put(browser, reader, setup.work, KB, purpose=purpose)).status_code
        for purpose in ("document-view", "notebook-output", "board")
    }
    # The bytes of a change that will be refused: the refusal keeps them.
    answers["a file's"] = (await put(browser, reader, setup.work, KB)).status_code
    writer = (await put(browser, setup.owners, setup.work, KB, purpose="board")).status_code

    assert answers == {"document-view": 200, "notebook-output": 200, "board": 403, "a file's": 200}
    assert writer == 200


async def test_a_person_stores_so_much_in_a_day(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    setup = await a_session(test_session)
    first = await put(browser, setup.owners, setup.work, 600 * KB)
    refusal = await put(browser, setup.owners, setup.work, 600 * KB)
    picture = await put(browser, setup.owners, setup.work, 600 * KB, purpose="board")
    smaller = await put(browser, setup.owners, setup.work, 300 * KB)

    assert (first.status_code, refusal.status_code, picture.status_code, smaller.status_code) == (200, 413, 413, 200)
    assert refusal.json() == {
        "rejected": True,
        "reason": "That passes the 1 MB that may be stored in a day. Try again tomorrow.",
    }

    monkeypatch.setattr(storing, "now", lambda: now() + timedelta(days=1))
    assert (await put(browser, setup.owners, setup.work, 600 * KB)).status_code == 200


async def test_what_is_there_already_or_never_arrived_is_not_counted(browser: TestClient, test_session: TestSession):
    setup = await a_session(test_session)
    data = b"a" * 900 * KB
    where = f"/wsfs/workspaces/{setup.work.id}/blobs/{hashlib.sha256(data).hexdigest()}"

    mismatch = await put(browser, setup.owners, setup.work, 900 * KB, digest="0" * 64)
    again = [(await browser.put(where, headers=setup.owners, content=data)).status_code for _ in range(3)]

    assert (mismatch.status_code, again) == (409, [200, 200, 200])


async def test_the_guests_of_a_workspace_share_one_persons_allowance(
    browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("DAILY_UPLOAD_MB", "2")
    setup = await a_session(test_session)
    secret = await made(browser, setup.owners, setup.work)
    guests = [(await a_guest(browser, secret))[2] for _ in range(3)]

    stored = [(await put(browser, guest, setup.work, 900 * KB)).status_code for guest in guests]
    owner = await put(browser, setup.owners, setup.work, 900 * KB)

    assert (stored, owner.status_code) == ([200, 200, 413], 200)


async def test_zero_is_no_limit(browser: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DAILY_UPLOAD_MB", "0")
    setup = await a_session(test_session)

    assert {(await put(browser, setup.owners, setup.work, 600 * KB)).status_code for _ in range(3)} == {200}


async def test_a_file_too_large_is_told_how_large_one_can_be(browser: TestClient, test_session: TestSession):
    setup = await a_session(test_session)

    refusal = await put(browser, setup.owners, setup.work, 2 * storing.MB + 1)

    assert (refusal.status_code, refusal.json()["reason"]) == (413, "A file can be 2 MB at most.")
