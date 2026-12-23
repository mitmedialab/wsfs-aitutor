"""Is everything anybody wrote still readable? Every version of every file is
put together again from the beginning, and held to what was written down about
it when it was saved.

    ./backend/cli/prod-compose.sh run --rm --no-deps -T app python scripts/check_history.py

`cli/alert.sh --nightly` runs it. It leaves with 1 when something is damaged,
its last three lines saying what; DEPLOY.md, "Damaged work", says what to do.

WHAT IT CHECKS, workspace by workspace:

- each file's changes fit one another, and each version is as long as the text
  that was saved;
- the newest text kept beside them (`wsfs_text_cache`) is what they add up to;
- a file's head says what its logs say last, and no change is missing from the
  workspace's count;
- a write that was refused, or kept because it had reached nobody, still reads;

and then that the texts files were made with are the ones their names say, and
that every stored file any row names is there. On this host's disk each is read
whole; of a bucket, only whether it is there is asked.

SAFE WHILE A CLASS WORKS. Its connection can't write. It reads one workspace in
one short transaction, then rests as long as that took (`--rest`), at the lowest
priority. It prints ids, never a name or what anybody wrote.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import UUID

if not __package__:  # run by its path, which leaves the backend off sys.path
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import Row, TextClause
from sqlalchemy import text as sql
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.config import ConfigFromEnvironment, config_to_url
from wsfs import refusals
from wsfs.backend import blob_store
from wsfs.blobs import Blobs, names_bytes
from wsfs.contract import Refusal
from wsfs.diff import apply_delta, invert_delta
from wsfs.models import RefusedText
from wsfs.text import DamagedText, Text, digest_of, size_of, unseed

SHOWN = 200
"""Problems printed one by one. Past that, their number says enough."""

HEADS = sql("""
    SELECT h.entry_id
    FROM wsfs_heads h
    LEFT JOIN LATERAL (SELECT id, name, position FROM wsfs_names
        WHERE entry_id = h.entry_id ORDER BY position DESC LIMIT 1) n ON true
    LEFT JOIN LATERAL (SELECT id, parent_entry_id FROM wsfs_parentage
        WHERE entry_id = h.entry_id ORDER BY position DESC LIMIT 1) p ON true
    LEFT JOIN LATERAL (SELECT id, deleted FROM wsfs_deletions
        WHERE entry_id = h.entry_id ORDER BY position DESC LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT * FROM (
        (SELECT id, position, 'text' AS kind FROM wsfs_text_content
            WHERE entry_id = h.entry_id ORDER BY position DESC LIMIT 1)
        UNION ALL
        (SELECT id, position, 'binary' FROM wsfs_blob_content
            WHERE entry_id = h.entry_id ORDER BY position DESC LIMIT 1)
    ) either ORDER BY position DESC LIMIT 1) c ON true
    WHERE h.workspace_id = :workspace AND
        (h.name, h.name_version, h.name_position, h.parent_entry_id, h.parent_version,
         h.deleted, h.deleted_version, h.content_version, h.content_position, h.content_kind)
        IS DISTINCT FROM
        (n.name, n.id, n.position, p.parent_entry_id, p.id, d.deleted, d.id, c.id, c.position, c.kind)
""")

FILES = sql("""
    SELECT e.id, h.entry_id IS NOT NULL AS has_head, k.content_id, k.content
    FROM wsfs_entries e
    LEFT JOIN wsfs_heads h ON h.entry_id = e.id
    LEFT JOIN wsfs_text_cache k ON k.entry_id = e.id
    WHERE e.workspace_id = :workspace
""")

CHAIN = sql("""
    SELECT t.id, t.position, t.size, t.delta, s.content AS seed
    FROM wsfs_text_content t LEFT JOIN wsfs_texts s ON s.digest = t.seed
    WHERE t.entry_id = :entry ORDER BY t.position
""")

COUNT = sql("""
    SELECT count(DISTINCT position) AS changes, coalesce(max(position), 0) AS last,
        (SELECT position FROM wsfs_workspace_heads WHERE workspace_id = :workspace) AS counted
    FROM (
        SELECT entry_id, position FROM wsfs_names
        UNION ALL SELECT entry_id, position FROM wsfs_parentage
        UNION ALL SELECT entry_id, position FROM wsfs_deletions
        UNION ALL SELECT entry_id, position FROM wsfs_text_content
        UNION ALL SELECT entry_id, position FROM wsfs_blob_content
    ) change JOIN wsfs_entries e ON e.id = change.entry_id
    WHERE e.workspace_id = :workspace
""")

STORED = sql("""
    SELECT hash FROM wsfs_blob_content
    UNION SELECT hash FROM wsfs_loose_blobs
    UNION SELECT picture FROM wsfs_chat_attachments WHERE picture IS NOT NULL
    UNION SELECT hash FROM wsfs_refused_blob_content WHERE reason <> :never_stored
""")


@dataclass
class Report:
    problems: list[str] = field(default_factory=list)
    workspaces: int = 0
    versions: int = 0
    refused: int = 0
    stored: int = 0


async def _ask(session: AsyncSession, question: TextClause, **values: object) -> Sequence[Row[Any]]:
    return (await (await session.connection()).execute(question, values)).all()


async def _check_chain(session: AsyncSession, file: UUID, cached: tuple[UUID, str] | None, report: Report) -> None:
    """One file's text, put together from the beginning. Where a change
    doesn't fit, also back from the newest text, as the app then reads it
    (`Text._read_from_both_ends`): what only one end reaches is right, and
    where the two differ nobody can say which is."""
    rows = await _ask(session, CHAIN, entry=file)
    report.versions += len(rows)
    text, forwards = "", list[int]()
    for row in rows:
        try:
            text = apply_delta(text, unseed(row.delta, row.seed))
        except (ValueError, KeyError, TypeError):
            break
        if size_of(text) != row.size:
            break
        forwards.append(hash(text))
    if cached is not None and (not rows or cached[0] != rows[-1].id or size_of(cached[1]) != rows[-1].size):
        report.problems.append(f"file {file}: its cached text is not what was last saved")
        cached = None
    first_misfit = len(forwards)
    if first_misfit == len(rows) and (cached is None or hash(cached[1]) == forwards[-1]):
        return

    backwards = dict[int, int]()
    if cached is not None:
        text, at = cached[1], len(rows) - 1
        backwards[at] = hash(text)
        while at > 0:
            try:
                text = apply_delta(text, invert_delta(unseed(rows[at].delta, rows[at].seed)))
            except (ValueError, KeyError, TypeError):
                break
            at -= 1
            if size_of(text) != rows[at].size:
                break
            backwards[at] = hash(text)

    lost = [at for at in range(first_misfit, len(rows)) if at not in backwards]
    doubtful = [at for at in range(first_misfit) if backwards.get(at, forwards[at]) != forwards[at]]
    misfit = [first_misfit] if first_misfit < len(rows) else []
    stretch: list[int] = sorted({*lost, *doubtful, *misfit})
    where = str(rows[stretch[0]].id) + (f" to {rows[stretch[-1]].id}" if len(stretch) > 1 else "")
    found = [
        *([f"{len(lost)} versions can't be read"] if lost else []),
        *([f"{len(doubtful)} may be shown wrong or not at all"] if doubtful else []),
    ]
    report.problems.append(f"file {file}: its history is damaged at {where}; {', '.join(found) or 'every version still reads'}")


async def _check_workspace(session: AsyncSession, workspace: UUID, report: Report) -> None:
    for file, has_head, content_id, content in await _ask(session, FILES, workspace=workspace):
        if not has_head:
            report.problems.append(f"file {file}: it has no head")
        await _check_chain(session, file, None if content_id is None else (content_id, content), report)
    for (file,) in await _ask(session, HEADS, workspace=workspace):
        report.problems.append(f"file {file}: its head is not what its history says last")
    [(changes, last, counted)] = await _ask(session, COUNT, workspace=workspace)
    if not changes == last == (counted or 0):
        report.problems.append(
            f"workspace {workspace}: {changes} changes are there, the last is number {last}, and {counted} were counted"
        )
    text = Text()
    for row in (await session.exec(select(RefusedText).where(col(RefusedText.workspace_id) == workspace))).all():
        report.refused += 1
        try:
            _ = await refusals.text_of(session, text, row)
        except DamagedText:
            report.problems.append(f"workspace {workspace}: what was kept of the refused write {row.id} can't be read")


async def check(blobs: Blobs | None = None, *, rest: float = 1.0) -> Report:
    """Check everything. `rest` is how long to do nothing after each piece of
    work, in times what that piece took."""
    report = Report()
    engine = create_async_engine(
        config_to_url(ConfigFromEnvironment()),
        poolclass=NullPool,
        isolation_level="REPEATABLE READ",
        connect_args={"server_settings": {"default_transaction_read_only": "on", "application_name": "check-history"}},
    )

    async def rested(since: float) -> None:
        await asyncio.sleep(rest * (time.monotonic() - since))

    try:
        async with AsyncSession(engine) as session:
            workspaces = await _ask(session, sql("SELECT id FROM workspaces ORDER BY id"))
            await session.rollback()
            for (workspace,) in workspaces:
                began = time.monotonic()
                await _check_workspace(session, workspace, report)
                await session.rollback()
                session.expunge_all()
                report.workspaces += 1
                await rested(began)

            began = time.monotonic()
            for digest, size, content in await _ask(session, sql("SELECT digest, size, content FROM wsfs_texts")):
                if digest_of(content) != digest or size_of(content) != size:
                    report.problems.append(f"the text {digest}, which files were made with, is not the one its name says")
            stored = await _ask(session, STORED, never_stored=Refusal.BYTES_NEVER_STORED)
            await session.rollback()
            await rested(began)
    finally:
        await engine.dispose()

    blobs = blobs or blob_store()
    for (digest,) in stored:
        if not names_bytes(digest):
            continue  # a refused write that named nothing there could be
        began = time.monotonic()
        report.stored += 1
        if not await blobs.holds(digest):
            report.problems.append(f"the stored file {digest} is missing or damaged")
        await rested(began)
    return report


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="check-history", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--rest", type=float, default=1.0, help="how long to rest after each workspace, in times what it took (default 1)")
    args = parser.parse_args(argv)
    logging.disable(logging.ERROR)  # `refusals` logs what is counted here
    began = time.monotonic()
    report = await check(rest=args.rest)
    checked = (
        f"{report.workspaces} workspaces, {report.versions} versions, {report.refused} refused writes "
        f"and {report.stored} stored files in {time.monotonic() - began:.0f} s"
    )
    if not report.problems:
        print(f"Checked {checked}: nothing is damaged.")
        return 0
    for problem in report.problems[:SHOWN]:
        print(problem)
    # What `cli/alert.sh` sends is the last three lines.
    print(f"\nDAMAGED: {len(report.problems)} problems in {checked}.\nThe first: {report.problems[0]}.")
    print("Delete nothing. DEPLOY.md, \"Damaged work\", says what to do.")
    return 1


if __name__ == "__main__":
    _ = os.nice(19)
    raise SystemExit(asyncio.run(main()))
