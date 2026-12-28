"""Everything kept about one person, as one zip: for their own request to see
it, or a school's.

    ./backend/cli/export-person.sh someone@example.edu

which runs `python -m scripts.export_person someone@example.edu` in the
backend's container and keeps what it prints, the zip. In it (its README.txt
says the same to whoever opens it):

- `work/<workspace>/files/`: their files as they are now;
- `work/<workspace>/history.jsonl`: every change to them, oldest first, each
  save with the whole text it left;
- `chats/<workspace>.md`: what they asked the tutor and what it answered;
- `kept-aside.jsonl`: what they typed that was refused, or was kept because it
  had reached nobody;
- `stored/<SHA-256>.<type>`: every picture, plot and other file of bytes that
  any of the rest names;
- `rows/<table>.jsonl`: each row about them, as the database has it: their
  runs, and what each answer read and cost, are only here.

WHOSE. Theirs is what is in the workspaces they own and what they did in
anybody's. Of other people it holds only what they did in this person's files
(a save, a run), under an id and no name: a teacher's own conversation with the
tutor about this person's work is the teacher's. `TABLES_LEFT_OUT` says which
tables aren't in it, and why; a table in neither place fails
`scripts/__tests__/export_person.py`, so what is new has to be put somewhere.

READ ONLY, and as of one moment: one REPEATABLE READ, READ ONLY transaction.
"""

from __future__ import annotations

import argparse
import asyncio
import heapq
import json
import mimetypes
import re
import sys
import zipfile
from collections.abc import AsyncIterator
from typing import Any, BinaryIO
from uuid import UUID

from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select, text
from sqlmodel.ext.asyncio.session import AsyncSession

from database.config import ConfigFromEnvironment, config_to_url
from database.models.user import User
from llms.tutor.contract import describe_failure
from wsfs import refusals
from wsfs.backend import blob_store
from wsfs.blobs import Blobs
from wsfs.diff import apply_delta
from wsfs.models import BlobContent, Deletion, Entry, Name, Parent, RefusedText, SharedText, TextContent
from wsfs.text import Text, unseed

ANYBODYS_IN_THEIR_FILES = (
    "wsfs_names",
    "wsfs_parentage",
    "wsfs_deletions",
    "wsfs_text_content",
    "wsfs_blob_content",
    "wsfs_executions",
)
"""Tables whose rows everybody in a workspace is shown, whoever's they are."""

UNDER = {
    "wsfs_entries": ("workspace_id", "workspaces"),
    "given_starter_files": ("workspace_id", "workspaces"),
    "wsfs_watched_files": ("workspace_id", "workspaces"),
    "wsfs_snapshot_differences": ("snapshot_id", "wsfs_snapshots"),
    "wsfs_chat_attachments": ("message_id", "wsfs_chat_questions"),
    "wsfs_chat_choices": ("message_id", "wsfs_chat_questions"),
    "wsfs_chat_usage": ("answer_id", "wsfs_chat_answers"),
    "wsfs_chat_timings": ("answer_id", "wsfs_chat_answers"),
    "wsfs_chat_prefills": ("answer_id", "wsfs_chat_answers"),
    "wsfs_chat_prefill_reads": ("prefill_id", "wsfs_chat_prefills"),
}
"""Tables that name nobody: whose a row is, is whose the row it is under is."""

THEIRS = (
    "course_enrollments",
    "activity_user_access_blocks",
    "lti_people",
    "workspaces",
    "workspace_subscriptions",
    "wsfs_cloned_entries",
    "wsfs_loose_blobs",
    "wsfs_snapshots",
    "wsfs_chat_questions",
    "wsfs_chat_answers",
    "wsfs_refused_names",
    "wsfs_refused_parentage",
    "wsfs_refused_deletions",
    "wsfs_refused_text_content",
    "wsfs_refused_blob_content",
    "wsfs_taken_ids",
    "wsfs_unknown_entries",
)
"""Tables whose rows are the person's in `user_id`, and nobody else's business."""

TABLES_LEFT_OUT = {
    "wsfs_heads": "where each file stands, which its history says",
    "wsfs_workspace_heads": "a count of the changes in the history",
    "wsfs_text_cache": "the newest text of each file, which its history ends in",
    "wsfs_refused_text_cache": "texts that kept-aside.jsonl holds",
    "wsfs_documents": "the file's text again, as live typing is merged, whose history has it",
    "wsfs_document_updates": "what a save typed, or which versions a write was between, on its way there: the versions have the text",
    "wsfs_chat_said_so_far": "an answer still being given; it is a chat once it ends",
    "wsfs_stream_tokens": "secrets that last a minute",
    "agent_tokens": "keys an admin made, not that person's work",
}
"""Tables that lead to a person and aren't in the export, each with why."""

CUT_SHORT = {
    "stopped": "They stopped the tutor here.",
    "interrupted": "The tutor was cut off here: the server restarted.",
}
"""What an answer that neither finished nor failed ends with (`ChatAnswer.cut_short`)."""

SECRET = {"workspaces": ("guest_link_hash",)}


def whose(table: str) -> str:
    """The SQL condition on `t`, a row of `table`, that it is about `:person`."""
    if table in UNDER:
        column, parent = UNDER[table]
        return f"t.{column} IN (SELECT t.id FROM {parent} t WHERE {whose(parent)})"
    if table == "wsfs_loose_blobs":
        # A picture anybody put on their board, or a run of their file made, is
        # part of what they were shown. One a teacher sent the tutor isn't.
        return (
            "(t.user_id = :person OR (t.purpose <> 'document-view'"
            f" AND t.workspace_id IN (SELECT t.id FROM workspaces t WHERE {whose('workspaces')})))"
        )
    if table in ANYBODYS_IN_THEIR_FILES:
        return f"(t.user_id = :person OR t.entry_id IN (SELECT t.id FROM wsfs_entries t WHERE {whose('wsfs_entries')}))"
    return "t.user_id = :person"


def _safe(name: str) -> str:
    """A name as one part of a path in the zip, on any system that opens it."""
    cleaned = re.sub(r'[\x00-\x1f/\\:*?"<>|]', "_", name).strip()
    return cleaned if cleaned.strip(".") else f"_{cleaned}"


class Export:
    def __init__(self, session: AsyncSession, blobs: Blobs, person: User, out: BinaryIO):
        self.session = session
        self.blobs = blobs
        self.person = person
        self.zip = zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED)
        self.missing: set[str] = set()
        self.labels: dict[UUID, str] = {}

    async def write(self) -> None:
        self.zip.writestr("README.txt", README)
        await self._person()
        async for workspace_id in self._ids("workspaces"):
            await self._work(workspace_id, f"work/{await self._label(workspace_id)}")
        await self._chats()
        await self._kept_aside()
        for table in (*THEIRS, *ANYBODYS_IN_THEIR_FILES, *UNDER):
            await self._rows(table)
        await self._stored()
        if self.missing:
            self.zip.writestr("missing.txt", "Named in the rest, and not found in storage:\n" + "\n".join(sorted(self.missing)) + "\n")
        self.zip.close()

    async def _query(self, sql: str, **values: Any) -> AsyncIterator[Any]:
        """Rows as they come, not all in memory: a history can be long."""
        result = await (await self.session.connection()).stream(text(sql), {"person": self.person.id, **values})
        async for row in result:
            yield row

    async def _ids(self, table: str) -> AsyncIterator[UUID]:
        for (one,) in [row async for row in self._query(f"SELECT t.id FROM {table} t WHERE {whose(table)} ORDER BY t.id")]:
            yield one

    async def _label(self, workspace_id: UUID) -> str:
        """What to call a workspace in a path: what it is for, and enough of
        its id to tell two apart."""
        if workspace_id not in self.labels:
            found = [
                row
                async for row in self._query(
                    "SELECT w.kind, w.user_id = :person, coalesce(a.name, c.name, '') FROM workspaces w"
                    " LEFT JOIN workspaces f ON f.id = w.for_workspace_id"
                    " LEFT JOIN course_activities a ON a.id = coalesce(w.activity_id, f.activity_id)"
                    " LEFT JOIN courses c ON c.id = w.course_id WHERE w.id = :workspace",
                    workspace=workspace_id,
                )
            ]
            kind, own, name = found[0]
            said = f"{name} ({kind}{'' if own else ', not theirs'}, {str(workspace_id)[-8:]})"
            self.labels[workspace_id] = _safe(said)
        return self.labels[workspace_id]

    async def _person(self) -> None:
        courses = [
            {"course": course, "role": role}
            async for course, role in self._query(
                "SELECT c.name, t.role FROM course_enrollments t JOIN courses c ON c.id = t.course_id"
                " WHERE t.user_id = :person ORDER BY 1"
            )
        ]
        who = {
            "id": str(self.person.id),
            "email": self.person.email,
            "guest": self.person.guest,
            "platform_admin": self.person.platform_admin,
            "courses": courses,
        }
        self.zip.writestr("person.json", json.dumps(who, indent=2, ensure_ascii=False) + "\n")

    async def _saves(self, workspace_id: UUID) -> AsyncIterator[tuple[int, Any, Any]]:
        """Every text save in a workspace, in order, with the shared text a
        file made from one names."""
        connection = await self.session.connection()
        table = TextContent.__table__  # pyright: ignore[reportAttributeAccessIssue]
        rows = await connection.stream(
            select(table, col(SharedText.content).label("seed_text"))
            .join(Entry, col(Entry.id) == table.c.entry_id)
            .outerjoin(SharedText, col(SharedText.digest) == table.c.seed)
            .where(col(Entry.workspace_id) == workspace_id)
            .order_by(table.c.position)
        )
        async for row in rows:
            yield row.position, TextContent, row

    async def _work(self, workspace_id: UUID, at: str) -> None:
        """One workspace: its history, replayed, and then the files that leaves."""
        connection = await self.session.connection()
        others: list[tuple[int, Any, Any]] = []
        for log in (Name, Parent, Deletion, BlobContent):
            table = log.__table__  # pyright: ignore[reportAttributeAccessIssue]
            rows = await connection.execute(
                select(table).join(Entry, col(Entry.id) == table.c.entry_id).where(col(Entry.workspace_id) == workspace_id)
            )
            others.extend((row.position, log, row) for row in rows)
        order = {log: place for place, log in enumerate((Name, Parent, Deletion, BlobContent))}
        others.sort(key=lambda one: (one[0], order[one[1]]))

        names: dict[UUID, str] = {}
        parents: dict[UUID, UUID | None] = {}
        deleted: dict[UUID, bool] = {}
        texts: dict[UUID, str] = {}
        """The text each entry's chain has reached: a save is the change from
        it, also when the file held bytes in between."""
        holds: dict[UUID, Any] = {}
        """What each file holds now: a hash, or None for its text."""

        def path(entry: UUID) -> list[str]:
            parts: list[str] = []
            here: UUID | None = entry
            while here is not None and len(parts) < 1000:
                parts.append(names.get(here, "?"))
                here = parents.get(here)
            return parts[::-1]

        def gone(entry: UUID) -> bool:
            here: UUID | None = entry
            for _ in range(1000):
                if here is None or deleted.get(here):
                    return here is not None
                here = parents.get(here)
            return True

        # A create is several rows of one position. The rest of it goes before
        # its text, so that the text's line can say where the file is.
        with self.zip.open(f"{at}/history.jsonl", "w", force_zip64=True) as history:
            async for _, log, row in _merged(others, self._saves(workspace_id)):
                entry, said = row.entry_id, {}
                if log is Name:
                    names[entry] = row.name
                    said = {"change": "named", "name": row.name}
                elif log is Parent:
                    parents[entry] = row.parent_entry_id
                    said = {"change": "put in", "folder": row.parent_entry_id}
                elif log is Deletion:
                    deleted[entry] = row.deleted
                    said = {"change": "deleted" if row.deleted else "undeleted"}
                elif log is BlobContent:
                    holds[entry] = row.hash
                    said = {"change": "saved", "origin": row.origin, "stored": row.hash, "type": row.mime, "size": row.size}
                else:
                    texts[entry] = apply_delta(texts.get(entry, ""), unseed(row.delta, row.seed_text))
                    holds[entry] = None
                    said = {"change": "saved", "origin": row.origin, "text": texts[entry]}
                about = {
                    "at": row.timestamp.isoformat(),
                    "by": row.user_id,
                    "file": entry,
                    "path": "/".join(path(entry)),
                    "version": row.id,
                }
                history.write(json.dumps(about | said, default=str, ensure_ascii=False).encode() + b"\n")

        for entry, digest in holds.items():
            if gone(entry):
                continue
            where = "/".join([at, "files", *map(_safe, path(entry))])
            if digest is None:
                self.zip.writestr(where, texts[entry])
            elif (data := await self._bytes(digest)) is not None:
                self.zip.writestr(where, data)

    async def _chats(self) -> None:
        asked: dict[UUID, list[Any]] = {}
        async for row in self._query(
            "SELECT q.workspace_id, q.timestamp, q.text, a.timestamp, a.text, a.failure, a.cut_short FROM wsfs_chat_questions q"
            " LEFT JOIN wsfs_chat_answers a ON a.message_id = q.id WHERE q.user_id = :person ORDER BY q.timestamp, q.id"
        ):
            asked.setdefault(row[0], []).append(row)
        for workspace_id, rows in asked.items():
            parts = []
            for _, asked_at, question, answered_at, answer, failure, cut_short in rows:
                parts.append(f"## Asked, {asked_at:%Y-%m-%d %H:%M:%S} UTC\n\n{question}\n")
                if answered_at is None:
                    parts.append("## Not answered\n")
                    continue
                parts.append(f"## Answered, {answered_at:%Y-%m-%d %H:%M:%S} UTC\n\n{answer}\n")
                # As the page says it (`Assistant.svelte`).
                if failure is not None:
                    parts.append(f"(The tutor stopped before finishing: {describe_failure(failure)})\n")
                elif cut_short is not None:
                    parts.append(f"({CUT_SHORT[cut_short]})\n")
            self.zip.writestr(f"chats/{await self._label(workspace_id)}.md", "\n".join(parts))

    async def _kept_aside(self) -> None:
        reader = Text()
        with self.zip.open("kept-aside.jsonl", "w", force_zip64=True) as out:
            async for refusal_id in self._ids("wsfs_refused_text_content"):
                row = await self.session.get_one(RefusedText, refusal_id)
                line = {
                    "at": row.timestamp.isoformat(),
                    "file": row.entry_id,
                    "in": await self._label(row.workspace_id),
                    "why": row.reason,
                    "origin": row.origin,
                    "text": await refusals.text_of(self.session, reader, row),
                }
                out.write(json.dumps(line, default=str, ensure_ascii=False).encode() + b"\n")

    async def _rows(self, table: str) -> None:
        without = "".join(f" - '{column}'" for column in SECRET.get(table, ()))
        lines = self._query(f"SELECT (to_jsonb(t){without})::text FROM {table} t WHERE {whose(table)}")
        with self.zip.open(f"rows/{table}.jsonl", "w", force_zip64=True) as out:
            async for (line,) in lines:
                out.write(line.encode() + b"\n")

    async def _bytes(self, digest: str) -> bytes | None:
        """The bytes of a hash, or None and a line in `missing.txt`."""
        if not await self.blobs.holds(digest):
            self.missing.add(digest)
            return None
        return await self.blobs.read(digest)

    async def _stored(self) -> None:
        """Every file of bytes any row in the export names, once."""
        named = " UNION ".join(
            f"SELECT t.{column} AS hash, {mime} AS mime FROM {table} t WHERE {whose(table)} AND t.{column} IS NOT NULL{but}"
            for table, column, mime, but in (
                ("wsfs_blob_content", "hash", "t.mime", ""),
                ("wsfs_loose_blobs", "hash", "t.mime", ""),
                ("wsfs_chat_attachments", "picture", "NULL", ""),
                # A file that was refused because its bytes never came.
                ("wsfs_refused_blob_content", "hash", "t.mime", " AND t.reason <> 'content bytes were never stored'"),
            )
        )
        # Whoever sent them may not have said what they are, and a file made of
        # them does: "" sorts first.
        found = self._query(f"SELECT hash, max(mime) FROM ({named}) named GROUP BY hash ORDER BY hash")
        for digest, mime in [row async for row in found]:
            data = await self._bytes(digest)
            if data is not None:
                kind = mimetypes.guess_extension((mime or "").split(";")[0].strip()) or ""
                # Mostly pictures, which deflating again only makes slower.
                self.zip.writestr(f"stored/{digest}{kind}", data, zipfile.ZIP_STORED)


async def _merged(others: list[tuple[int, Any, Any]], saves: AsyncIterator[tuple[int, Any, Any]]):
    """The rows of every log in the order they were accepted, a position's
    text last."""
    waiting = heapq.merge(others, key=lambda one: one[0])
    next_other = next(waiting, None)
    async for save in saves:
        while next_other is not None and next_other[0] <= save[0]:
            yield next_other
            next_other = next(waiting, None)
        yield save
    while next_other is not None:
        yield next_other
        next_other = next(waiting, None)


README = """What the tutor's workspace keeps about one person.

person.json           who they are here, and their courses
work/<workspace>/     each workspace that is theirs:
    files/            the files as they are now
    history.jsonl     every change, oldest first; each save has the whole
                      text it left, or the name of a file in stored/
chats/<workspace>.md  what they asked the tutor, and what it answered
kept-aside.jsonl      what they typed that wasn't accepted, or that was kept
                      because it had reached nobody, and why
stored/               pictures, plots and other files, named by their SHA-256
rows/<table>.jsonl    each row about them as the database has it. Runs, with
                      what they printed, are in rows/wsfs_executions.jsonl
missing.txt           only if there is one: files in stored/ that were not
                      found in storage

A .jsonl file has one JSON object on each line. Times are UTC. People are
named by an id; person.json has this person's. Other people's appear where
they changed or ran something in these files.
"""


async def export(who: str, out: BinaryIO, blobs: Blobs | None = None) -> Export:
    """Write the zip of the person with this email or id to `out`."""
    engine = create_async_engine(
        config_to_url(ConfigFromEnvironment()),
        poolclass=NullPool,
        isolation_level="REPEATABLE READ",
        connect_args={"server_settings": {"default_transaction_read_only": "on", "application_name": "export-person"}},
    )
    try:
        async with AsyncSession(engine) as session:
            try:
                found = col(User.id) == UUID(who)
            except ValueError:
                found = col(User.email) == who.strip().lower()
            person = (await session.exec(select(User).where(found))).first()
            if person is None:
                raise LookupError(f"There is no account with the email or id {who!r}.")
            one = Export(session, blobs or blob_store(), person, out)
            await one.write()
            return one
    finally:
        await engine.dispose()


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="export-person", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("who", help="their email, or their account's id")
    args = parser.parse_args(argv)
    if sys.stdout.isatty():
        print("This prints a zip: send it to a file.", file=sys.stderr)
        return 1
    out, sys.stdout = sys.stdout.buffer, sys.stderr  # a stray print would spoil the zip
    try:
        done = await export(args.who, out)
    except LookupError as reason:
        print(reason, file=sys.stderr)
        return 1
    out.flush()
    if done.missing:
        print(f"NOTE: {len(done.missing)} files were not found in storage. missing.txt names them.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
