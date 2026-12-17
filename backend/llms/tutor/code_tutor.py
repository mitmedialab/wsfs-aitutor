"""The tutor in the student's workspace: what it can look at, and what it can offer.

Every question to a tutor that can use tools is offered these (`routes.py`),
after the board's or the document's own tools when one of those is open. The
same list every time for each kind of question, so a provider can serve the
prompt's start from its cache.

The tools are carried out in two places:

  SERVER   list_files, read_file, search_files, read_run_output -- reads,
           done here against the workspace as it stood when the question was
           asked (`Looking`). Each one checks first that the asking person may
           still read the workspace, by the same rule the routes use.
  BROWSER  show_lines, propose_edit, create_file -- the student's screen. The
           call goes to the browser in the answer stream, like the board's
           tools; see `frontend/src/lib/tutor/code.svelte.ts`.

THE STUDENT STAYS IN CHARGE OF THEIR CODE. No tool here changes a file.
`propose_edit` and `create_file` put a card in the chat, answer "proposed" at
once, and only the student's click applies them -- as one step that Ctrl-Z
takes back. A tool that edits without that click is deliberately absent.
"""

from __future__ import annotations

import fnmatch
import re
import unicodedata
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Awaitable, Callable, Literal, Mapping, Protocol, Sequence
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from llms.providers.base import Tool
from wsfs import place, reconstruct
from wsfs.backend import Backend
from wsfs.contract import TextBody, Versions
from wsfs.models import (
    BlobContent,
    Entry,
    Execution,
    RefusedBlob,
    RefusedText,
    Snapshotted,
    TextContent,
)
from wsfs.service import Workspaces

from . import tutor as tutoring

WORKSPACE_SYSTEM = """\
YOU CAN LOOK AROUND THE STUDENT'S WORKSPACE, with tools. The files sent with \
the question are the ones on their screen; everything else is a read away.
- list_files: every file, with its size.
- read_file: a file's lines, numbered. The number and the tab after it are not \
part of the file. Read part of a long file with start_line and end_line.
- search_files: find text, or a regular expression, in every text file.
- read_run_output: what their latest runs of a file printed, and whether they \
raised.
These see the files as they were when the student asked.

On their screen:
- show_lines: open a file and highlight lines in it, to point at code instead \
of quoting it.
- propose_edit: offer one small change -- the exact text to replace, copied \
from the file with its indentation, and what to put there instead. The student \
sees it as a card with the change and an Apply button. Nothing changes unless \
they press it, and you are not told whether they did: read the file again if it \
matters.
- create_file: offer a new file, the same way.

How to use them:
- Look before you guess. When the answer depends on a file you have not been \
shown, or on what the program printed, read it.
- Point rather than paste: show_lines and a sentence beat copying their code \
back to them.
- Offer an edit only when they ask you for code, or are stuck after trying. \
Keep it to the few lines that matter and say in a sentence what it changes and \
why. Never rewrite a whole file or hand over a whole solution: the work is \
theirs.
- Never say you changed a file. You cannot; you can only offer.\
"""
"""What a tutor with these tools is told about them. Said with every question
that offers them, after the system prompts the question already carries."""

_PATH = {
    "type": "string",
    "description": "The file's path in the workspace, as list_files gives it: `main.py`, `src/util.py`.",
}

TOOLS: list[Tool] = [
    Tool(
        name="list_files",
        description=(
            "List every file in the student's workspace, with its size and whether it is text, "
            "as the workspace was when the student asked."
        ),
        input_schema={"type": "object", "properties": {}},
    ),
    Tool(
        name="read_file",
        description=(
            "Read a text file in the student's workspace, as it was when they asked. Each line comes "
            "numbered: the number and a tab, then the line. Long files come a part at a time; ask for "
            "more with start_line and end_line."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "start_line": {"type": "integer", "description": "The first line to read, from 1. Default 1."},
                "end_line": {"type": "integer", "description": "The last line to read. Default: as many as fit."},
            },
            "required": ["path"],
        },
    ),
    Tool(
        name="search_files",
        description=(
            "Search every text file in the student's workspace for a piece of text, or a regular "
            "expression. Answers path:line: text for each line that matches."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "What to look for."},
                "regex": {"type": "boolean", "description": "Read the pattern as a Python regular expression. Default false: plain text."},
                "ignore_case": {"type": "boolean", "description": "Default false."},
                "path_glob": {
                    "type": "string",
                    "description": "Only files whose path matches, e.g. `*.py` or `src/*`. Default: every file.",
                },
            },
            "required": ["pattern"],
        },
    ),
    Tool(
        name="read_run_output",
        description=(
            "What the student's latest runs printed, newest first, and whether each one raised. "
            "With a path, that file's runs; without one, the latest runs of any file."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "runs": {"type": "integer", "description": "How many runs, 1 to 5. Default 1."},
            },
        },
    ),
    Tool(
        name="show_lines",
        description=(
            "Open a file on the student's screen and highlight lines in it, to point at code "
            "without quoting it."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "start_line": {"type": "integer"},
                "end_line": {"type": "integer"},
            },
            "required": ["path", "start_line", "end_line"],
        },
    ),
    Tool(
        name="propose_edit",
        description=(
            "Offer the student one small change to a text file. They see the change as a card with "
            "Apply and Dismiss buttons, and nothing changes unless they press Apply. `find` is the "
            "exact text to replace, copied from the file without line numbers and with its "
            "indentation, and must be in the file exactly once: include a neighbouring line if it "
            "is not unique. Answers at once, before they choose."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "find": {"type": "string", "description": "The exact text to replace."},
                "replace": {"type": "string", "description": "What to put in its place."},
                "why": {"type": "string", "description": "What the change does, in a sentence the student reads on the card."},
            },
            "required": ["path", "find", "replace", "why"],
        },
    ),
    Tool(
        name="create_file",
        description=(
            "Offer the student a new file. They see it as a card with Create and Dismiss buttons, "
            "and nothing is made unless they press Create. Answers at once, before they choose."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "content": {"type": "string"},
                "why": {"type": "string", "description": "What the file is for, in a sentence the student reads on the card."},
            },
            "required": ["path", "content", "why"],
        },
    ),
]
"""Every workspace tool, in the order the model is given them."""

SERVER_TOOLS = ("list_files", "read_file", "search_files", "read_run_output")
"""The ones carried out here; the rest go to the browser."""


MOST_BYTES_READ = 1_000_000
"""The largest file `read_file` and `search_files` will open. A file this big
is data, not a program, and folding it to answer one question costs more than
the answer is worth."""

MOST_LINES_SHOWN = 400
"""How many lines one `read_file` answers with at most."""

MOST_CHARACTERS_SHOWN = 24_000
"""How much text one `read_file` answers with at most -- under the 32,000 the
tool loop keeps of any result, so a cut is always one this module chose and
said it made."""

MOST_MATCHES = 50
"""How many lines one search answers with at most."""

LONGEST_MATCH_SHOWN = 200
"""Characters of each matching line shown; minified files have long lines."""

MOST_RUNS = 5
"""How many runs one `read_run_output` answers with at most."""

MOST_OUTPUT_SHOWN = 6_000
"""Characters of each run's output shown, middle removed. See `_abridged`."""

MOST_LISTED = 300
"""How many paths one `list_files` answers with at most."""


ServerTool = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


class Mounted(Protocol):
    """One of the tutor's other folders, as `Looking` reads it (`mounts.Mount`)."""

    @property
    def at(self) -> str: ...
    @property
    def workspace(self) -> UUID | None: ...
    @property
    def about(self) -> str: ...


# -- what the tutor can see -------------------------------------------------------------


@dataclass(frozen=True)
class _Content:
    kind: Literal["text", "binary"]
    size: int
    mime: str


@dataclass(frozen=True)
class _File:
    path: str
    entry: UUID
    content_version: UUID | None
    content: _Content | None
    """None when the version named could not be found: work that never reached
    this server."""
    workspace: UUID | None = None
    """The workspace it is in, for a file in one of the tutor's other folders
    (`mounts.py`); None for the student's own."""


@dataclass(frozen=True)
class _Seen:
    files: dict[str, _File]
    as_of: str
    """How the reads describe what they read, e.g. "as it was when the student
    asked"."""


def _ok(text: str, **data: Any) -> dict[str, Any]:
    return {"ok": True, "text": text, "images": [], "data": data or None}


def _refused(text: str) -> dict[str, Any]:
    return {"ok": False, "text": text, "images": [], "data": None}


@dataclass
class Looking:
    """One question's view of its workspace: what the read tools read.

    BUILT PER QUESTION, in `routes.py`, and handed to the tool loop as
    closures (`server_tools`), because a tool call carries only its input and
    every read here needs to know whose question it is answering.

    THE SNAPSHOT THE QUESTION WAS ASKED AT, when it has one taken by the
    asking person: the files as they were on that person's screen, unsaved
    typing included (a snapshot names drafts too; see `reconstruct.py`).
    Drafts are only ever the asker's own: content kept aside is looked up by
    the asking person's id as well as the workspace's. A question without
    such a snapshot reads the workspace as it is now, accepted versions only,
    and every answer says which of the two it read.

    WHAT IS READ IS KEPT for the rest of the answer: the tree once, each
    file's text the first time it is asked for. The snapshot does not
    change, and an answer is a minute at most.
    """

    backend: Backend
    workspace_id: UUID
    user_id: UUID
    snapshot: UUID | None
    authorize: Callable[[UUID, UUID], Awaitable[Any]]
    """The routes' own rule for who may read a workspace
    (`authorize_workspace_access`): raises when the person may not. Asked
    before every read, since an answer outlives the request that asked."""
    asked: datetime | None = None
    """When the question was asked, for saying how long before it a run was."""
    mounted: Sequence[Mounted] = ()
    """The tutor's other folders, beside the student's workspace: each
    path they are at (`/course`), the workspace there (None for one nobody
    has made yet, which reads as empty), and what it is. See `mounts.py`."""

    _seen: _Seen | None = field(default=None, init=False, repr=False)
    _elsewhere: dict[str, _File] | None = field(default=None, init=False, repr=False)
    _texts: dict[str, str | None] = field(default_factory=dict, init=False, repr=False)

    async def _allowed(self) -> bool:
        try:
            await self.authorize(self.workspace_id, self.user_id)
        except Exception:  # noqa: BLE001 -- any refusal is a refusal
            return False
        return True

    async def own(self) -> _Seen:
        """The student's workspace's files as this question sees them. See
        the class."""
        if self._seen is None:
            async with self.backend.database.session() as session:
                self._seen = await _from_snapshot(
                    session, self.backend.schema, self.workspace_id, self.user_id, self.snapshot
                ) or await _live(session, self.backend.schema, self.workspace_id, self.snapshot)
        return self._seen

    async def elsewhere(self) -> dict[str, _File]:
        """The files in the tutor's other folders, as they are now, by their
        whole path (`/course/README.md`)."""
        if self._elsewhere is None:
            found: dict[str, _File] = {}
            async with self.backend.database.session() as session:
                for mount in self.mounted:
                    if mount.workspace is None:
                        continue
                    live = await _live(session, self.backend.schema, mount.workspace, None)
                    for path, file in live.files.items():
                        whole = f"{mount.at}/{path}"
                        found[whole] = replace(file, path=whole, workspace=mount.workspace)
            self._elsewhere = found
        return self._elsewhere

    @property
    def mounts(self) -> list[str]:
        """Where the other folders are: `/course`, `/tutor`, ..."""
        return [mount.at for mount in self.mounted]

    def forget(self, at: str) -> None:
        """Read the folder at `at` afresh next time: the tutor just wrote it."""
        self._elsewhere = None
        for path in [path for path in self._texts if path.startswith(at + "/")]:
            del self._texts[path]

    async def seen(self) -> _Seen:
        """Every file this question can read: the student's, then the other
        folders'."""
        own = await self.own()
        if not self.mounted:
            return own
        return _Seen(files={**own.files, **await self.elsewhere()}, as_of=own.as_of)

    async def text(self, file: _File) -> str | None:
        """A text file's contents, or None for anything else."""
        if file.path not in self._texts:
            self._texts[file.path] = await self._read(file)
        return self._texts[file.path]

    async def _read(self, file: _File) -> str | None:
        if file.content is None or file.content.kind != "text":
            return None
        if file.content_version is None:
            return ""
        async with self.backend.database.session() as session:
            [one] = await reconstruct.reconstructed(
                session,
                self.backend.schema.text,
                file.workspace or self.workspace_id,
                [Versions(id=file.entry, content_version=file.content_version)],
            )
        return one.content.content if isinstance(one.content, TextBody) else None

    # -- the tools --------------------------------------------------------------------

    async def list_files(self, _: dict[str, Any]) -> dict[str, Any]:
        """`list_files`: every path, with its kind and size -- the student's
        workspace, then each of the tutor's other folders."""
        if not await self._allowed():
            return _refused(NOT_ALLOWED)
        seen = await self.own()
        paths = sorted(seen.files)
        lines = [_described(seen.files[path]) for path in paths[:MOST_LISTED]]
        more = f"\n…and {len(paths) - MOST_LISTED} more." if len(paths) > MOST_LISTED else ""
        said = (
            f"The workspace has no files, {seen.as_of}."
            if not paths
            else f"The workspace {seen.as_of}: {len(paths)} file{'s' if len(paths) != 1 else ''}.\n"
            + "\n".join(lines)
            + more
        )
        if self.mounted:
            elsewhere = await self.elsewhere()
            for mount in self.mounted:
                inside = sorted(path for path in elsewhere if path.startswith(mount.at + "/"))
                said += f"\n\n{mount.at} -- {mount.about}: " + (
                    f"{len(inside)} file{'s' if len(inside) != 1 else ''}.\n"
                    + "\n".join(_described(elsewhere[path]) for path in inside[:MOST_LISTED])
                    if inside
                    else "empty."
                )
        return _ok(said)

    async def read_file(self, given: dict[str, Any]) -> dict[str, Any]:
        """`read_file`: numbered lines, a part at a time."""
        if not await self._allowed():
            return _refused(NOT_ALLOWED)
        seen = await self.seen()
        found = _find(seen, given.get("path"), self.mounts)
        if isinstance(found, str):
            return _refused(found)
        if found.content is None:
            return _refused(f"{found.path}'s contents could not be recovered.")
        if found.content.kind != "text":
            return _refused(
                f"{found.path} is not text ({found.content.mime}, {found.content.size:,} bytes),"
                " so it cannot be read as lines."
            )
        if found.content.size > MOST_BYTES_READ:
            return _refused(
                f"{found.path} is too large to read ({found.content.size:,} bytes). Use"
                " search_files to find the lines you need in it."
            )
        body = await self.text(found)
        if body is None:
            return _refused(f"{found.path}'s contents could not be recovered.")
        lines = body.split("\n")
        if lines and lines[-1] == "" and len(lines) > 1:
            lines.pop()
        total = len(lines)
        start = max(1, _integer(given.get("start_line"), 1))
        end = min(total, _integer(given.get("end_line"), total))
        if total == 0 or body == "":
            return _ok(f"{found.path} is empty, {seen.as_of}.", path=found.path, lines=0)
        if start > total:
            return _refused(f"{found.path} has only {total} line{'s' if total != 1 else ''}.")
        width = len(str(end))
        shown: list[str] = []
        used = 0
        last = start - 1
        for number in range(start, max(start, end) + 1):
            line = f"{number:>{width}}\t{lines[number - 1]}"
            if len(shown) >= MOST_LINES_SHOWN or used + len(line) + 1 > MOST_CHARACTERS_SHOWN:
                break
            shown.append(line)
            used += len(line) + 1
            last = number
        head = f"{found.path}, lines {start}-{last} of {total}, {seen.as_of}:"
        tail = (
            f"\n(Stopped at line {last} to keep this short. Read on with start_line={last + 1}.)"
            if last < end
            else ""
        )
        return _ok(f"{head}\n" + "\n".join(shown) + tail, path=found.path, lines=total)

    async def search_files(self, given: dict[str, Any]) -> dict[str, Any]:
        """`search_files`: path:line: text for each matching line."""
        if not await self._allowed():
            return _refused(NOT_ALLOWED)
        pattern = str(given.get("pattern") or "")
        if pattern == "":
            return _refused("Give a pattern to search for.")
        flags = re.IGNORECASE if given.get("ignore_case") else 0
        try:
            matcher = re.compile(pattern if given.get("regex") else re.escape(pattern), flags)
        except re.error as reason:
            return _refused(f"That is not a regular expression Python can read: {reason}.")
        glob = str(given.get("path_glob") or "").strip()

        seen = await self.seen()
        found: list[str] = []
        files_matching = 0
        too_large: list[str] = []
        for path in sorted(seen.files):
            if glob and not _globbed(path, glob):
                continue
            file = seen.files[path]
            if file.content is None or file.content.kind != "text":
                continue
            if file.content.size > MOST_BYTES_READ:
                too_large.append(path)
                continue
            body = await self.text(file)
            if not body:
                continue
            here = 0
            for number, line in enumerate(body.split("\n"), start=1):
                if matcher.search(line) is None:
                    continue
                here += 1
                if len(found) < MOST_MATCHES:
                    cut = line if len(line) <= LONGEST_MATCH_SHOWN else line[:LONGEST_MATCH_SHOWN] + "…"
                    found.append(f"{path}:{number}: {cut}")
            files_matching += 1 if here else 0
        skipped = f"\nNot searched, too large: {', '.join(too_large)}." if too_large else ""
        if not found:
            return _ok(f"Nothing matches {pattern!r}, {seen.as_of}.{skipped}", matches=0)
        more = "" if len(found) < MOST_MATCHES else f" (the first {MOST_MATCHES} shown)"
        return _ok(
            f"Lines matching {pattern!r} in {files_matching} file{'s' if files_matching != 1 else ''},"
            f" {seen.as_of}{more}:\n" + "\n".join(found) + skipped,
            matches=len(found),
        )

    async def read_run_output(self, given: dict[str, Any]) -> dict[str, Any]:
        """`read_run_output`: the latest recorded runs, newest first."""
        if not await self._allowed():
            return _refused(NOT_ALLOWED)
        seen = await self.own()
        wanted = max(1, min(MOST_RUNS, _integer(given.get("runs"), 1)))
        named = given.get("path")
        by_entry = {file.entry: file for file in seen.files.values()}

        query = select(Execution).where(col(Execution.workspace_id) == self.workspace_id)
        if named:
            found = _find(seen, named, self.mounts)
            if isinstance(found, str):
                return _refused(found)
            query = query.where(col(Execution.entry_id) == found.entry)
        async with self.backend.database.session() as session:
            rows = (
                await session.exec(query.order_by(col(Execution.timestamp).desc()).limit(wanted))
            ).all()
            ran = await _ran_versions(session, self.workspace_id, rows)

        if not rows:
            where = f" of {named}" if named else ""
            return _ok(f"No runs{where} have been recorded.", runs=0)
        blocks: list[str] = []
        for number, row in enumerate(rows, start=1):
            file = by_entry.get(row.entry_id)
            name = file.path if file else "a file no longer in the workspace"
            when = _when(row.timestamp, self.asked)
            ended = "ran without error" if row.ok else "raised an error"
            version = ran.get((row.snapshot, row.entry_id), "unknown")
            differs = (
                f" It ran a different version of {name} than the one the student asked about."
                if file and version != "unknown" and version != file.content_version
                else ""
            )
            printed = tutoring._abridged(  # pyright: ignore[reportPrivateUsage]
                _printed(row.outputs), f"the output of {name}", MOST_OUTPUT_SHOWN
            )
            blocks.append(
                f"Run {number}: {name}, {when}; it {ended}.{differs}\n"
                + (tutoring._fenced("", printed) if printed else "(no output)")  # pyright: ignore[reportPrivateUsage]
            )
        return _ok("Newest first.\n\n" + "\n\n".join(blocks), runs=len(rows))


NOT_ALLOWED = "The student may no longer read this workspace, so nothing in it can be read."


def server_tools(looking: Looking) -> Mapping[str, ServerTool]:
    """The read tools, bound to one question's `Looking`, by name -- what
    `Tutoring.start_with_tools` takes as `server`."""
    return {
        "list_files": looking.list_files,
        "read_file": looking.read_file,
        "search_files": looking.search_files,
        "read_run_output": looking.read_run_output,
    }


# -- reading the tree -------------------------------------------------------------------


async def _from_snapshot(
    session: AsyncSession,
    schema: Workspaces,
    workspace_id: UUID,
    user_id: UUID,
    snapshot: UUID | None,
) -> _Seen | None:
    """The files a snapshot the asking person took names, or None if there is
    no such snapshot.

    A snapshot names files only, so folders -- which hold the names of the
    folders a path is made of -- are read as they are now, tombstoned ones
    included: a folder renamed since the question is a rare thing, and a
    path with the new name in it still finds the file.
    """
    if snapshot is None:
        return None
    rows = (
        await session.exec(
            select(Snapshotted).where(
                col(Snapshotted.snapshot) == snapshot,
                col(Snapshotted.workspace_id) == workspace_id,
                col(Snapshotted.user_id) == user_id,
            )
        )
    ).all()
    if not rows:
        return None
    placed = await reconstruct.reconstructed(
        session,
        schema.text,
        workspace_id,
        [
            Versions(
                id=row.entry_id,
                name_version=row.name_version,
                parent_version=row.parent_version,
                deleted_version=row.deleted_version,
            )
            for row in rows
        ],
    )
    content_of = {row.entry_id: row.content_version for row in rows}
    contents = await _contents(
        session, workspace_id, user_id, {one for one in content_of.values() if one is not None}
    )
    folders = {
        node.id: (node.name, node.parent)
        for node in await schema.tree.nodes(session, workspace_id)
        if node.is_folder
    }
    files: dict[str, _File] = {}
    for one in placed:
        if one.deleted or one.name is None:
            continue
        path = _path_of(one.name, one.parent, folders)
        if path is None:
            continue
        version = content_of.get(one.id)
        files[path] = _File(
            path=path,
            entry=one.id,
            content_version=version,
            content=_Content("text", 0, "text/plain") if version is None else contents.get(version),
        )
    return _Seen(files=files, as_of="as it was when the student asked")


async def _live(
    session: AsyncSession, schema: Workspaces, workspace_id: UUID, snapshot: UUID | None
) -> _Seen:
    """The files as they are now: what the workspace has accepted, no drafts."""
    held = place.held_paths(await schema.tree.nodes(session, workspace_id))
    files_held = {place.joined(path): node for path, node in held.items() if not node.is_folder}
    contents = await _contents(
        session,
        workspace_id,
        None,
        {node.content_version for node in files_held.values() if node.content_version is not None},
    )
    why = (
        "this question was asked without a snapshot of the files"
        if snapshot is None
        else "the snapshot this question was asked at could not be found"
    )
    return _Seen(
        files={
            path: _File(
                path=path,
                entry=node.id,
                content_version=node.content_version,
                content=(
                    _Content("text", 0, "text/plain")
                    if node.content_version is None
                    else contents.get(node.content_version)
                ),
            )
            for path, node in files_held.items()
        },
        as_of=f"as it is now ({why})",
    )


async def _contents(
    session: AsyncSession, workspace_id: UUID, user_id: UUID | None, tokens: set[UUID]
) -> dict[UUID, _Content]:
    """What each content version is -- text or bytes, and how big -- without
    reading any of it.

    Applied versions by the workspace; versions kept aside (drafts, refused
    writes) only when `user_id` is given, and only that person's: a draft is
    work that reached nobody, and the tutor answering one person must not
    read another's.
    """
    if not tokens:
        return {}
    found: dict[UUID, _Content] = {}
    for log, kind in ((TextContent, "text"), (BlobContent, "binary")):
        rows = await session.exec(
            select(log.id, log.size, log.mime)
            .join(Entry, col(Entry.id) == col(log.entry_id))
            .where(col(Entry.workspace_id) == workspace_id, col(log.id).in_(tokens))
        )
        for token, size, mime in rows:
            found.setdefault(token, _Content(kind, size, mime))  # pyright: ignore[reportArgumentType]
    if user_id is not None:
        for refused, kind in ((RefusedText, "text"), (RefusedBlob, "binary")):
            rows = await session.exec(
                select(refused.transaction, refused.size, refused.mime).where(
                    col(refused.workspace_id) == workspace_id,
                    col(refused.user_id) == user_id,
                    col(refused.transaction).in_(tokens),
                )
            )
            for token, size, mime in rows:
                found.setdefault(token, _Content(kind, size, mime))  # pyright: ignore[reportArgumentType]
    return found


async def _ran_versions(
    session: AsyncSession, workspace_id: UUID, runs: Any
) -> dict[tuple[UUID, UUID], UUID | None]:
    """For each run, the content version of the file it ran, by (snapshot, entry)."""
    snapshots = {row.snapshot for row in runs}
    if not snapshots:
        return {}
    rows = await session.exec(
        select(Snapshotted.snapshot, Snapshotted.entry_id, Snapshotted.content_version).where(
            col(Snapshotted.workspace_id) == workspace_id,
            col(Snapshotted.snapshot).in_(snapshots),
        )
    )
    return {(snapshot, entry): version for snapshot, entry, version in rows}


def _path_of(
    name: str, parent: UUID | None, folders: Mapping[UUID, tuple[str, UUID | None]]
) -> str | None:
    """A file's path, walked up through the folders. None when a folder on the
    way is unknown, or the walk goes round in a circle."""
    parts = [name]
    walked: set[UUID] = set()
    at = parent
    while at is not None:
        if at in walked or at not in folders:
            return None
        walked.add(at)
        folder, at = folders[at]
        parts.append(folder)
    return "/".join(reversed(parts))


# -- small things -----------------------------------------------------------------------


def _find(seen: _Seen, asked: Any, mounts: Sequence[str] = ()) -> _File | str:
    """The file a model's path names, or why there is none.

    Forgiving where it costs nothing: `./main.py` and `/main.py` are
    `main.py`, and a path that ends one file's path names that file
    (`util.py` for `src/util.py`) when exactly one does. A path starting with
    one of `mounts` (`/course`) is in that folder, not the workspace, and
    must be whole; without its slash (`course/README.md`) it is the folder's
    only when the student has no such file.
    """
    wanted = unicodedata.normalize("NFC", str(asked or "")).strip()
    while wanted.startswith("./"):
        wanted = wanted[2:]
    mounted = wanted.startswith("/") and "/" + wanted.strip("/").split("/")[0] in mounts
    wanted = ("/" if mounted else "") + wanted.strip("/")
    if wanted in ("", "/"):
        return "Give a file's path."
    if wanted in seen.files:
        return seen.files[wanted]
    inside = [path for path in seen.files if path.startswith(wanted + "/")]
    if inside:
        return f"{wanted} is a folder. It holds: {', '.join(sorted(inside)[:30])}."
    if not mounted and "/" + wanted in seen.files and wanted.split("/")[0] in [at[1:] for at in mounts]:
        return seen.files["/" + wanted]
    ending = [
        path for path in seen.files if path.endswith("/" + wanted) and not (path.startswith("/") or mounted)
    ]
    if len(ending) == 1:
        return seen.files[ending[0]]
    if ending:
        return f"More than one file is called that: {', '.join(sorted(ending))}. Give the whole path."
    if mounted:
        at = "/" + wanted.strip("/").split("/")[0]
        held = sorted(path for path in seen.files if path.startswith(at + "/"))
        return f"There is no file {wanted}." + (
            f" {at} holds: {', '.join(held[:30])}{'…' if len(held) > 30 else ''}."
            if held
            else f" {at} is empty."
        )
    own = sorted(path for path in seen.files if not path.startswith("/"))
    some = own[:30]
    return (
        f"There is no file {wanted} in the workspace, {seen.as_of}."
        + (f" Its files: {', '.join(some)}{'…' if len(own) > 30 else ''}." if some else "")
    )


def _described(file: _File) -> str:
    if file.content is None:
        return f"{file.path}  (contents could not be recovered)"
    if file.content.kind == "text":
        return f"{file.path}  ({file.content.size:,} bytes)"
    return f"{file.path}  ({file.content.mime}, {file.content.size:,} bytes, not text)"


def _globbed(path: str, glob: str) -> bool:
    """Whether a path matches: the whole path, or -- for a glob with no folder
    in it -- the file's name, so `*.py` finds `src/util.py` too."""
    if fnmatch.fnmatchcase(path, glob):
        return True
    return "/" not in glob and fnmatch.fnmatchcase(path.rsplit("/", 1)[-1], glob)


def _integer(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _printed(outputs: Any) -> str:
    """A run's outputs (the kernel's, Jupyter-shaped) as the text a person saw:
    what was printed, results as plain text, an error as its traceback."""
    lines: list[str] = []
    for output in outputs if isinstance(outputs, list) else []:
        if isinstance(output, str):
            lines.append(output)
            continue
        if not isinstance(output, dict):
            lines.append(repr(output))
            continue
        kind = output.get("output_type")
        if kind == "stream" or "text" in output:
            text = output.get("text", "")
            lines.append("".join(text) if isinstance(text, list) else str(text))
        elif kind == "error":
            traceback = output.get("traceback") or []
            lines.append(
                "\n".join(str(one) for one in traceback)
                if traceback
                else f"{output.get('ename', 'Error')}: {output.get('evalue', '')}"
            )
        elif isinstance(output.get("data"), dict):
            data = output["data"]
            plain = data.get("text/plain")
            if plain is not None:
                lines.append("".join(plain) if isinstance(plain, list) else str(plain))
            else:
                lines.append(f"({', '.join(data)} output, not text)")
        else:
            lines.append(repr(output))
    return _ANSI.sub("", "\n".join(line.rstrip("\n") for line in lines)).strip()


def _when(at: datetime, asked: datetime | None) -> str:
    """When a run was recorded, said against when the question was asked."""
    if asked is None:
        return f"at {at:%Y-%m-%d %H:%M} UTC"
    seconds = (asked - at).total_seconds()
    if abs(seconds) < 60:
        return "moments before the question was asked" if seconds >= 0 else "moments after the question was asked"
    minutes = round(abs(seconds) / 60)
    span = f"{minutes} minute{'s' if minutes != 1 else ''}" if minutes < 120 else f"{round(minutes / 60)} hours"
    return f"{span} {'before' if seconds >= 0 else 'after'} the question was asked"
