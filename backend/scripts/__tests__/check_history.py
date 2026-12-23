"""The nightly check (`scripts/check_history.py`) says nothing of work that is
whole, and finds each kind of damage: in a change, in the text kept beside the
changes, in a file's head, in the count, in what was refused, and in storage."""

import os
import subprocess
import sys
from pathlib import Path
from uuid import UUID

import pytest
from sqlalchemy import text as sql

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.root import db
from scripts.check_history import check
from wsfs.blobs import FilesystemBlobs, digest_of
from wsfs.minted import mint
from wsfs.models import LooseBlob
from wsfs.__tests__.damaged import _write_a_history, me  # noqa: F401  (a fixture)
from wsfs.__tests__.records import _Client

PICTURE = b"a plot, allegedly"


@pytest.fixture
async def blobs(tmp_path: Path) -> FilesystemBlobs:
    store = FilesystemBlobs(tmp_path / "blobs")
    assert await store.store(digest_of(PICTURE), PICTURE)
    return store


@pytest.fixture
async def file(me: _Client, test_session: TestSession, test_student: TestStudent, test_workspace: TestWorkspace) -> UUID:  # noqa: F811
    """A file of twelve versions, a folder, a write that was refused, one that
    overtook its own create and is kept whole, and a picture."""
    entry, texts = await _write_a_history(me)
    first, *_ = texts
    _, answer = await me.write(entry, first, "typed against a version long gone\n")
    assert answer["rejected"] is True, answer
    _, answer = await me.write(mint(), mint(), "of a file nobody has heard of\n")
    assert answer["rejected"] is True, answer
    nothing = {"type": "binary", "hash": "no such thing", "size": 1, "mime": "image/png"}
    _, answer = await me.submit(op="write", id=str(entry), content_version=str(first), content=nothing)
    assert answer["rejected"] is True, answer
    _, answer = await me.submit(op="create", id=str(mint()), type="folder", name="folder", content=None)
    assert answer["rejected"] is False, answer
    test_session.add(
        LooseBlob(
            workspace_id=test_workspace.id, user_id=test_student.id, hash=digest_of(PICTURE), size=len(PICTURE), mime="image/png", purpose="plot"
        )
    )
    await test_session.commit()
    return entry


async def test_work_that_is_whole_is_nothing_to_report(file: UUID, blobs: FilesystemBlobs):
    report = await check(blobs, rest=0)
    assert report.problems == []
    assert (report.workspaces, report.versions, report.refused, report.stored) == (1, 12, 2, 1)


SIXTH = "(SELECT id FROM wsfs_text_content WHERE entry_id = :file ORDER BY position OFFSET 6 LIMIT 1)"

DAMAGE = {
    "a change that doesn't fit": (
        f"UPDATE wsfs_text_content SET delta = '[{{\"delete\": \"no such text\"}}]' WHERE id = {SIXTH}",
        "every version still reads",
    ),
    "a deletion moved by one, which keeps every length": (
        "UPDATE wsfs_text_content SET delta = jsonb_set(delta, '{0,retain}', to_jsonb((delta->0->>'retain')::int - 1)) "
        "WHERE id = (SELECT id FROM wsfs_text_content WHERE entry_id = :file AND delta->1 ? 'delete' ORDER BY position DESC LIMIT 1)",
        "1 may be shown wrong or not at all",
    ),
    "an insertion moved by one": (
        f"UPDATE wsfs_text_content SET delta = jsonb_set(delta, '{{0,retain}}', to_jsonb((delta->0->>'retain')::int - 1)) WHERE id = {SIXTH}",
        "may be shown wrong or not at all",
    ),
    "a change and the text kept beside it": (
        f"WITH other AS (UPDATE wsfs_text_cache SET content = 'x' WHERE entry_id = :file RETURNING 1) "
        f"UPDATE wsfs_text_content SET delta = '[{{\"insert\": \"x\"}}]' WHERE id = {SIXTH}",
        "6 versions can't be read",
    ),
    "the text kept beside the changes, cut short": (
        "UPDATE wsfs_text_cache SET content = left(content, 9) WHERE entry_id = :file",
        "cached text is not what was last saved",
    ),
    "the text kept beside the changes, as long as before": (
        "UPDATE wsfs_text_cache SET content = reverse(content) WHERE entry_id = :file",
        "1 may be shown wrong or not at all",
    ),
    "a head's name": ("UPDATE wsfs_heads SET name = 'other.py' WHERE entry_id = :file", "head is not what its history says"),
    "a head's version": (f"UPDATE wsfs_heads SET content_version = {SIXTH} WHERE entry_id = :file", "head is not what its history says"),
    "a head that is gone": ("DELETE FROM wsfs_heads WHERE entry_id = :file", "has no head"),
    "a version that is gone": (f"DELETE FROM wsfs_text_content WHERE id = {SIXTH}", "changes are there, the last is number"),
    "the text files were made with": (
        "UPDATE wsfs_texts SET content = reverse(content) WHERE digest = (SELECT seed FROM wsfs_text_content WHERE entry_id = :file AND seed IS NOT NULL)",
        "is not the one its name says",
    ),
    "a refused write": (
        "WITH other AS (DELETE FROM wsfs_refused_text_cache) "
        "UPDATE wsfs_refused_text_content SET delta = '[{\"retain\": 9999}]' WHERE entry_id = :file",
        "what was kept of the refused write",
    ),
}


@pytest.mark.parametrize("kind", DAMAGE)
async def test_each_kind_of_damage_is_found(kind: str, file: UUID, blobs: FilesystemBlobs):
    statement, said = DAMAGE[kind]
    async with db.engine.begin() as connection:
        done = await connection.execute(sql(statement), {"file": file} if ":file" in statement else {})
        assert done.rowcount == 1, statement
    problems = (await check(blobs, rest=0)).problems
    assert any(said in problem for problem in problems), problems


@pytest.mark.parametrize("left", [None, b"", PICTURE[:-1]], ids=["missing", "empty", "cut short"])
async def test_a_stored_file_that_is_not_what_its_row_says_is_found(left: bytes | None, file: UUID, blobs: FilesystemBlobs):
    path = blobs.root / digest_of(PICTURE)
    path.unlink() if left is None else path.write_bytes(left)
    assert (await check(FilesystemBlobs(blobs.root), rest=0)).problems == [
        f"the stored file {digest_of(PICTURE)} is missing or damaged"
    ]


async def test_it_runs_by_its_path_and_its_last_lines_say_what_is_wrong(file: UUID, blobs: FilesystemBlobs):
    """As `cli/alert.sh` runs it, which sends the last three lines."""

    def run() -> tuple[int, list[str]]:
        script = Path(__file__).parents[1] / "check_history.py"
        env = {**os.environ, "BLOB_S3_BUCKET": "", "DB_NAME": db.engine.url.database or ""}
        env.pop("PYTHONPATH", None)
        ran = subprocess.run([sys.executable, str(script), "--rest", "0"], env=env, cwd=blobs.root.parent, capture_output=True, text=True, timeout=60)
        return ran.returncode, (ran.stdout + ran.stderr).strip().splitlines()[-3:]

    code, said = run()
    assert (code, len(said)) == (0, 1), said
    assert "nothing is damaged" in said[0]

    async with db.engine.begin() as connection:
        await connection.execute(sql("UPDATE wsfs_heads SET name = 'secret-diary.py' WHERE entry_id = :file"), {"file": file})
    code, said = run()
    assert code == 1
    assert said[0].startswith("DAMAGED: 1 problems in 1 workspaces")
    assert str(file) in said[1] and "secret" not in " ".join(said)
