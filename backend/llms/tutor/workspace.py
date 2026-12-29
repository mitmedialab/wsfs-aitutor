"""The tutor in the student's workspace: what it can look at, and what it can offer.

The workspace's KIT (`kit.py`): every question to a tutor that can use tools is
offered these (`briefing.py`), after the documents' own tools when any is on
screen -- the reads always, and `propose_edit` and `create_file`
(`CHANGE_TOOLS`) unless the activity says the tutor changes nothing
(`TutorSettings.changes`) or its layout leaves nothing to change: the chat
alone, or one file, which can be edited and no other made. The same list every
time for each kind of question, so a provider can serve the prompt's start from
its cache.

The tools are carried out in two places:

  SERVER   list_files, read_file, search_files, file_history, read_run_output
           -- reads, done here against the files as they stood when the
           question was asked (`TutorView`). Each one checks first that the
           asking person may still read the workspace, by the same rule the
           routes use. `read_file` answers for a document on screen from what
           its editor sent instead (`screen.read_file`).
  BROWSER  show_lines, propose_edit, create_file -- the student's screen. The
           call goes to the browser in the answer stream, like the
           document's tools; see `frontend/src/lib/tutor/code.svelte.ts`.

THE STUDENT'S FILES ARE THEIRS TO WRITE. No tool here changes one.
`propose_edit` and `create_file` put a card in the chat, answer at once, and
only the student's click applies them -- as one step that Ctrl-Z takes back
-- unless the student has let the tutor apply its changes itself. The tutor
writes only its own folders (`mounts.py`).
"""

from __future__ import annotations

import asyncio
import fnmatch
import re
import time
import unicodedata
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Awaitable, Callable, Iterable, Literal, Mapping, Protocol, Sequence
from uuid import UUID

import regex
from sqlalchemy import literal
from sqlalchemy import select as select_columns
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from llms.providers.base import Tool
from wsfs import place, reconstruct, records
from wsfs.backend import Backend
from wsfs.contract import TextBody, Versions
from wsfs.models import (
    BlobContent,
    Entry,
    Execution,
    RefusedBlob,
    RefusedText,
    TextContent,
)
from wsfs.service import Workspaces
from wsfs.spent import Reader

from . import kept
from .images import IMAGE_MIMES
from .shown import abridge, fence
from .kit import Kit

SYSTEM = """\
YOU CAN LOOK AROUND THE STUDENT'S WORKSPACE, with tools. Each question lists \
their files, names the ones on their screen and says what their editor shows \
of each -- the lines in view, the cursor, a selection -- but not what is in \
them: read what you need. Their files are named as they see them: `main.py`, \
`src/util.py`.
- list_files: every file, with its size; or the files in one folder.
- read_file: a file's lines, numbered. The number and the tab after it are not \
part of the file. Read part of a long file with start_line and end_line, and \
an earlier version with `version`. An image file comes back as the picture.
- search_files: find text, or a regular expression, in every text file.
- file_history: a file's saved versions, newest first (numbered from 1, the \
oldest): when, by whom, how big.
- read_run_output: what their latest runs of a file printed, and whether they \
raised.
These see the files as they were when the student asked.
- show_lines: open a file on their screen and highlight lines in it, to point \
at code instead of quoting it.

Look before you guess: when the answer depends on what is in a file, or on \
what the program printed, read it -- start where their editor is. Point rather \
than paste: show_lines and a sentence beat copying their code back to them.\
"""
"""What a tutor is told about looking around the workspace. Said with every
question."""

CHANGES_SYSTEM = """\
To change their files:
- propose_edit: one small change to a text file -- the exact text to replace, \
copied from the file with its indentation, and what to put there instead. Keep \
it to the lines that matter, and say in a sentence what it changes and why.
- create_file: a new file.\
"""
"""What a tutor is told about changing the student's files, when it may
(`TutorSettings.changes`)."""

_PATH = {
    "type": "string",
    "description": "The file's path in the workspace, as list_files gives it: `main.py`, `src/util.py`.",
}

TOOLS: list[Tool] = [
    Tool(
        name="list_files",
        description=(
            "List every file in the student's workspace and your other folders, with its size and "
            "whether it is text, as they were when the student asked. With a path, only the files "
            "in that folder: `src`, `/course/skills`, `/activities/week-2`."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "A folder to list. Default: everything."},
            },
        },
    ),
    Tool(
        name="read_file",
        description=(
            "Read a text file in the student's workspace or your other folders, as it was when they "
            "asked. Each line comes numbered: the number and a tab, then the line. Long files come "
            "a part at a time; ask for more with start_line and end_line. With `version`, an earlier "
            "version, numbered as file_history lists them. An image file (PNG, JPEG, GIF, WebP) "
            "comes back as the picture."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "start_line": {"type": "integer", "description": "The first line to read, from 1. Default 1."},
                "end_line": {"type": "integer", "description": "The last line to read. Default: as many as fit."},
                "version": {
                    "type": "integer",
                    "description": "A version number from file_history. Default: the version the question sees.",
                },
                "picture": {
                    "type": "boolean",
                    "description": "For a document on their screen: also show it.",
                },
            },
            "required": ["path"],
        },
    ),
    Tool(
        name="search_files",
        description=(
            "Search every text file in the student's workspace and your other folders for a piece "
            "of text, or a regular expression. Answers path:line: text for each line that matches. "
            "Another activity's files are searched only when path_glob names it "
            "(`/activities/week-2/*`)."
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
        name="file_history",
        description=(
            "A file's saved versions, newest first: each one's number, when it was saved, who saved "
            "it, and its size. Works for the student's files and your folders alike, so it shows how "
            "their work -- or your own progress notes -- changed over time. Read one with "
            "read_file(path, version=N)."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "path": _PATH,
                "before_version": {
                    "type": "integer",
                    "description": "List only versions older than this one, to page back. Default: from the newest.",
                },
            },
            "required": ["path"],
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
            "Apply and Dismiss buttons, and nothing changes unless they press Apply (or have let "
            "you apply changes yourself: the result says which). `find` is the exact text to "
            "replace, copied from the file without line numbers and with its indentation, and must "
            "be in the file exactly once: include a neighboring line if it is not unique. Answers "
            "at once, before they choose."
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
            "and nothing is made unless they press Create (or have let you apply changes yourself: "
            "the result says which). Answers at once, before they choose."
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
"""Every workspace tool, in the order the model is given them: the ones that
look first, then the two that change the student's files (`CHANGE_TOOLS`)."""

CHANGE_TOOLS = ("propose_edit", "create_file")
"""The tools that change the student's files: offered only when the tutor may
(`TutorSettings.changes`)."""


ONLY_SYSTEM = """\
To change their file:
- propose_edit: one small change to {path} -- the exact text to replace, \
copied from the file with its indentation, and what to put there instead. Keep \
it to the lines that matter, and say in a sentence what it changes and why.
THE STUDENT SEES ONE FILE HERE, {path}, beside you, and it is the only file \
you may change: no other, and no new one.\
"""
"""What a tutor is told about changing the student's files when the activity
shows them one file beside the chat (`TutorSettings.layout`)."""


def kit(changes: bool, only: str | None = None) -> Kit:
    """The workspace's tools, and what the tutor is told about them: with the
    ones that change the student's files, or without. With `only`, the
    one file the student sees (the `file_and_chat` layout): `propose_edit`,
    for that file alone (`only_edits`), and no `create_file`."""
    if changes and only is not None:
        return Kit(
            system=f"{SYSTEM}\n\n{ONLY_SYSTEM.format(path=only)}",
            tools=tuple(tool for tool in TOOLS if tool.name != "create_file"),
        )
    if changes:
        return Kit(system=f"{SYSTEM}\n\n{CHANGES_SYSTEM}", tools=tuple(TOOLS))
    return Kit(system=SYSTEM, tools=tuple(tool for tool in TOOLS if tool.name not in CHANGE_TOOLS))


def only_edits(path: str) -> Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]:
    """A `propose_edit` preparer (`rounds.Preparer`) that answers a change to
    any file but `path` itself, without the browser: the server's half of
    the `file_and_chat` layout's rule, which the prompt alone can't keep."""

    async def prepare(tool_input: dict[str, Any]) -> dict[str, Any]:
        named_path = str(tool_input.get("path", "")).strip().lstrip("/")
        if named_path != path:
            return {"result": {"ok": False, "text": f"Not changed: the only file you may change here is {path}."}}
        return {"input": tool_input}

    return prepare

SERVER_TOOLS = ("list_files", "read_file", "search_files", "file_history", "read_run_output")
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

LONGEST_SEARCH_SECONDS = 2.0
"""How long one search may spend matching. Some patterns (`(a+)+$`) take
longer than anybody will wait on a line of forty characters."""

MOST_RUNS = 5
"""How many runs one `read_run_output` answers with at most."""

MOST_OUTPUT_SHOWN = 6_000
"""Characters of each run's output shown, middle removed. See `shown.abridge`."""

MOST_PATHS_LISTED = 300
"""How many paths one `list_files` answers with at most."""

MOST_VERSIONS_COMPARED = 10
"""How many of a file's newest versions are compared with what a tool showed
of it, to keep the version rather than the text (`find_saved_text`)."""

MOST_VERSIONS_LISTED = 20
"""How many versions one `file_history` answers with at most."""


ServerTool = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


class Folder(Protocol):
    """One of the tutor's other folders, as `TutorView` reads it
    (`mounts.Mount`)."""

    @property
    def at(self) -> str: ...
    @property
    def workspace(self) -> UUID | None: ...
    @property
    def about(self) -> str: ...
    @property
    def lazy(self) -> bool:
        """Read only when a tool asks for a path in it: another activity's
        folders, which most questions never need."""
        ...


AuthorLabel = Callable[[UUID | None, UUID], Awaitable[str]]
"""Who saved a version, in words for the model: given the workspace (None for
the student's own) and the user id the version was saved under."""


# -- what the tutor can see -------------------------------------------------------------


@dataclass(frozen=True)
class _Content:
    kind: Literal["text", "binary"]
    size: int
    mime: str
    digest: str | None = None
    """The sha256 of the bytes, for a binary file: what `read_file` names to
    show an image."""


NOT_ARRIVED = "its text has not reached the server yet"
"""What is said of a file whose version, as the snapshot names it, isn't here."""


def _say_not_arrived(path: str) -> str:
    return (
        f"{path} was on the student's screen, but {NOT_ARRIVED}: their connection may be slow or lost. "
        "You have not seen it. Say so if the question hangs on it, and ask them to ask again in a moment."
    )


@dataclass(frozen=True)
class _File:
    path: str
    entry: UUID
    content_version: UUID | None
    content: _Content | None
    """None when the version named could not be found: a save that has not
    reached this server, or never will (`wsfs.records`). The tutor is told so
    (`NOT_ARRIVED`), and never shown another version in its place."""
    workspace: UUID | None = None
    """The workspace it is in, for a file in one of the tutor's other folders
    (`mounts.py`); None for the student's own."""
    reader: Reader = Reader()
    """Who reads its version, and of what moment: the student, of their
    snapshot, for a file that was on their screen. Else what the workspace
    holds, and nothing that was kept beside it."""


@dataclass(frozen=True)
class _FileSet:
    files: dict[str, _File]
    as_of: str
    """How the reads describe what they read, e.g. "as it was when the student
    asked"."""


@dataclass(frozen=True)
class _Version:
    """One saved version of a file, numbered from its first."""

    number: int
    content_version: UUID
    saved_at: datetime
    user_id: UUID | None
    """None for a version nobody's screen said: what people typed at the same
    time, put together (`wsfs.models.Origin.MERGE`)."""
    size: int
    kind: Literal["text", "binary"]


def _ok(text: str, **data: Any) -> dict[str, Any]:
    return {"ok": True, "text": text, "images": [], "data": data or None}


def _refuse(text: str) -> dict[str, Any]:
    return {"ok": False, "text": text, "images": [], "data": None}


async def _default_author(workspace: UUID | None, user_id: UUID) -> str:
    return "someone"


MERGED = "nobody (it is what people typed at the same time, put together)"
"""How `file_history` says who saved a version that has no author."""


@dataclass
class TutorView:
    """One question's view of the files: what the read tools read.

    The student's workspace is at the top, named as they see their files
    (`main.py`). Beside it are the tutor's other folders, at paths that start
    with a slash (`/course/README.md`; see `mounts.py`).

    BUILT PER QUESTION, in `briefing.py`, and handed to the tool loop as
    closures (`server_tools`), because a tool call carries only its input and
    every read here needs to know whose question it is answering.

    THE SNAPSHOT THE QUESTION WAS ASKED AT, when it has one taken by the
    asking person: the files as they were on that person's screen, unsaved
    typing included (a snapshot names drafts too; see `reconstruct.py`).
    Drafts are only ever the asker's own: content kept aside is looked up by
    the asking person's id as well as the workspace's. A question without
    such a snapshot reads the workspace as it is now, accepted versions only,
    and every answer says which of the two it read. The other folders are
    always read as they are now.

    WHAT IS READ IS KEPT for the rest of the answer: each tree once, each
    file's text the first time it is asked for. The snapshot does not
    change, and an answer is minutes at most. A folder the tutor writes is
    read afresh after (`reload`).
    """

    backend: Backend
    workspace_id: UUID
    user_id: UUID
    workspace_snapshot_id: UUID | None
    """The snapshot the question was asked at (`UserQuery.workspace_snapshot_id`)."""
    authorize: Callable[[UUID, UUID], Awaitable[Any]]
    """The routes' own rule for who may read a workspace
    (`authorize_workspace_access`): raises when the person may not. Asked
    before every read, since an answer outlives the request that asked."""
    asked_at: datetime | None = None
    """When the question was asked, for saying how long before it a run or a
    version was."""
    folders: Sequence[Folder] = ()
    """The tutor's other folders, beside the student's workspace: each
    path they are at (`/course`), the workspace there (None for one nobody
    has made yet, which reads as empty), and what it is. See `mounts.py`."""
    author_label: AuthorLabel = _default_author
    """Who saved a version, for `file_history` (`mounts.author_label`)."""

    _student_files: _FileSet | None = field(default=None, init=False, repr=False)
    _folder_files: dict[str, _File] | None = field(default=None, init=False, repr=False)
    _open_folders: set[str] = field(default_factory=set, init=False, repr=False)
    """The lazy folders a tool has asked into, by where they are."""
    _texts: dict[str, str | None] = field(default_factory=dict, init=False, repr=False)

    async def _may_read(self) -> bool:
        try:
            await self.authorize(self.workspace_id, self.user_id)
        except Exception:  # noqa: BLE001 -- any refusal is a refusal
            return False
        return True

    async def student_files(self) -> _FileSet:
        """The student's workspace's files as this question sees them. See
        the class."""
        if self._student_files is None:
            async with self.backend.database.session() as session:
                self._student_files = await _files_at_snapshot(
                    session, self.backend.schema, self.workspace_id, self.user_id, self.workspace_snapshot_id
                ) or await _current_files(session, self.backend.schema, self.workspace_id, self.workspace_snapshot_id)
        return self._student_files

    async def folder_files(self) -> dict[str, _File]:
        """The files in the tutor's other folders, as they are now, by their
        whole path (`/course/README.md`): every folder that isn't lazy, and
        the lazy ones a tool has asked into (`open`)."""
        if self._folder_files is None:
            files: dict[str, _File] = {}
            async with self.backend.database.session() as session:
                for folder in self.folders:
                    if folder.workspace is None or (folder.lazy and folder.at not in self._open_folders):
                        continue
                    current = await _current_files(session, self.backend.schema, folder.workspace, None)
                    for path, file in current.files.items():
                        whole = f"{folder.at}/{path}"
                        files[whole] = replace(file, path=whole, workspace=folder.workspace)
            self._folder_files = files
        return self._folder_files

    def open(self, path: str) -> None:
        """Read the lazy folders `path` is in, or holds, from now on:
        `/activities/week-2/work/main.py` opens `/activities/week-2/work`, and
        `/activities/week-2` opens all three of that activity's."""
        target = "/" + path.strip().strip("/")
        to_open = {
            folder.at
            for folder in self.folders
            if folder.lazy
            and folder.at not in self._open_folders
            and (target == folder.at or target.startswith(folder.at + "/") or folder.at.startswith(target + "/"))
            and target != "/" + folder.at.strip("/").split("/")[0]
        }
        if to_open:
            self._open_folders |= to_open
            self._folder_files = None

    @property
    def roots(self) -> list[str]:
        """The top of each other folder: `/course`, `/tutor`, `/activities`."""
        return sorted({"/" + folder.at.strip("/").split("/")[0] for folder in self.folders})

    def reload(self, at: str) -> None:
        """Read the folder at `at` afresh next time: the tutor just wrote it."""
        self._folder_files = None
        for path in [path for path in self._texts if path.startswith(at + "/")]:
            del self._texts[path]

    async def all_files(self) -> _FileSet:
        """Every file this question can read: the student's, then the other
        folders'."""
        student = await self.student_files()
        if not self.folders:
            return student
        return _FileSet(files={**student.files, **await self.folder_files()}, as_of=student.as_of)

    async def text(self, file: _File) -> str | None:
        """A text file's contents, or None for anything else."""
        if file.path not in self._texts:
            self._texts[file.path] = await self._read(file)
        return self._texts[file.path]

    async def read_texts(self, files: Iterable[_File]) -> None:
        """Read each of these that `text` has not been asked for yet, a
        workspace at a time instead of a file at a time."""
        by_workspace: dict[tuple[UUID, Reader], list[_File]] = {}
        for file in files:
            is_text = file.content is not None and file.content.kind == "text"
            if is_text and file.content_version is not None and file.path not in self._texts:
                by_workspace.setdefault((file.workspace or self.workspace_id, file.reader), []).append(file)
        if not by_workspace:
            return
        async with self.backend.database.session() as session:
            for (workspace_id, reader), unread in by_workspace.items():
                rebuilt = await reconstruct.reconstruct_filesystem(
                    session,
                    self.backend.schema.text,
                    workspace_id,
                    [Versions(id=file.entry, content_version=file.content_version) for file in unread],
                    reader,
                )
                for file, one in zip(unread, rebuilt):
                    self._texts[file.path] = one.content.content if isinstance(one.content, TextBody) else None

    async def _read(self, file: _File, content_version: UUID | None = None) -> str | None:
        if file.content is None or file.content.kind != "text":
            return None
        version = content_version or file.content_version
        if version is None:
            return ""
        async with self.backend.database.session() as session:
            [one] = await reconstruct.reconstruct_filesystem(
                session,
                self.backend.schema.text,
                file.workspace or self.workspace_id,
                [Versions(id=file.entry, content_version=version)],
                file.reader,
            )
        return one.content.content if isinstance(one.content, TextBody) else None

    async def _find_file(self, path: Any) -> tuple[_FileSet, _File | str]:
        """Every file, and the one a model's path names or why there is none
        -- having opened the lazy folder it is in."""
        self.open(str(path or ""))
        files = await self.all_files()
        return files, _resolve(files, path, self.roots)

    async def entry_named(self, path: Any) -> UUID | None:
        """The file a model's path names, by its id; None when it names none."""
        _, file = await self._find_file(path)
        return None if isinstance(file, str) else file.entry

    # -- the tools --------------------------------------------------------------------

    async def list_files(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`list_files`: every path, with its kind and size -- the student's
        workspace, then each of the tutor's other folders. With a path, the
        files in that folder only."""
        if not await self._may_read():
            return _refuse(NO_ACCESS)
        folder = str(tool_input.get("path") or "").strip()
        if folder and folder.strip("/.") != "":
            return await self._list_folder(folder)
        student = await self.student_files()
        paths = sorted(student.files)
        lines = [_listing_line(student.files[path]) for path in paths[:MOST_PATHS_LISTED]]
        more = f"\n…and {len(paths) - MOST_PATHS_LISTED} more." if len(paths) > MOST_PATHS_LISTED else ""
        answer = (
            f"The workspace has no files, {student.as_of}."
            if not paths
            else f"The workspace {student.as_of}: {_count(len(paths), 'file')}.\n" + "\n".join(lines) + more
        )
        if self.folders:
            folder_files = await self.folder_files()
            for one in self.folders:
                if one.lazy:
                    continue
                inside = sorted(path for path in folder_files if path.startswith(one.at + "/"))
                answer += f"\n\n{one.at} -- {one.about}: " + (
                    f"{_count(len(inside), 'file')}.\n"
                    + "\n".join(_listing_line(folder_files[path]) for path in inside[:MOST_PATHS_LISTED])
                    if inside
                    else "empty."
                )
            lazy = [one for one in self.folders if one.lazy]
            if lazy:
                answer += (
                    f"\n\n/activities -- the student's other activities in this course: "
                    f"{_count(len(lazy), 'folder')}, read when you ask for one (list_files with its path)."
                )
        return _ok(answer)

    async def _list_folder(self, raw_path: str) -> dict[str, Any]:
        """The files under one folder, or the folders under a lazy one's
        parent (`/activities`)."""
        folder = unicodedata.normalize("NFC", raw_path).strip()
        while folder.startswith("./"):
            folder = folder[2:]
        top = "/" + folder.strip("/").split("/")[0]
        in_folder = folder.startswith("/") and top in self.roots
        folder = ("/" if in_folder else "") + folder.strip("/")
        self.open(folder)
        files = await self.all_files()
        inside = sorted(path for path in files.files if path.startswith(folder + "/"))
        lazy_here = [one for one in self.folders if one.lazy and one.at.startswith(folder + "/")]
        if not inside and not lazy_here:
            if folder in files.files:
                return _refuse(f"{folder} is a file, not a folder. Read it with read_file.")
            return _refuse(f"There is no folder {folder}.")
        lines = [_listing_line(files.files[path]) for path in inside[:MOST_PATHS_LISTED]]
        if lazy_here and not inside:
            lines = [f"{one.at}  -- {one.about}" for one in lazy_here]
            return _ok(f"{folder}: {_count(len(lazy_here), 'folder')}.\n" + "\n".join(lines))
        more = f"\n…and {len(inside) - MOST_PATHS_LISTED} more." if len(inside) > MOST_PATHS_LISTED else ""
        return _ok(f"{folder}, {files.as_of}: {_count(len(inside), 'file')}.\n" + "\n".join(lines) + more)

    async def read_file(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_file`: numbered lines, a part at a time."""
        if not await self._may_read():
            return _refuse(NO_ACCESS)
        files, file = await self._find_file(tool_input.get("path"))
        if isinstance(file, str):
            return _refuse(file)
        if file.content is None:
            return _refuse(_say_not_arrived(file.path))
        as_of = files.as_of
        body: str | None
        if tool_input.get("version") is not None:
            versions = await self._versions(file)
            number = _as_int(tool_input.get("version"), 0)
            version = next((one for one in versions if one.number == number), None)
            if version is None:
                return _refuse(
                    f"{file.path} has no version {tool_input.get('version')}; "
                    + (f"its versions are 1 to {len(versions)}." if versions else "it has no saved versions.")
                )
            if version.kind != "text":
                return _refuse(f"Version {number} of {file.path} is not text, so it cannot be read as lines.")
            if version.size > MOST_BYTES_READ:
                return _refuse(f"Version {number} of {file.path} is too large to read ({version.size:,} bytes).")
            body = await self._read(file, version.content_version)
            read_version = version.content_version
            as_of = f"version {number} of {len(versions)}, saved {_time_before_question(version.saved_at, self.asked_at)}"
        else:
            if file.content.kind != "text" and file.content.mime in IMAGE_MIMES and file.content.digest:
                # A picture is shown as one: the tool loop puts it before the
                # model once it is sure a workspace here holds it.
                return {
                    "ok": True,
                    "text": f"{file.path}, a picture ({file.content.mime}, {file.content.size:,} bytes), {as_of}:",
                    "images": [file.content.digest],
                    "data": {"path": file.path},
                }
            if file.content.kind != "text":
                return _refuse(
                    f"{file.path} is not text ({file.content.mime}, {file.content.size:,} bytes),"
                    " so it cannot be read as lines."
                )
            if file.content.size > MOST_BYTES_READ:
                return _refuse(
                    f"{file.path} is too large to read or search ({file.content.size:,} bytes, and the"
                    f" most is {MOST_BYTES_READ:,}). Say so, and ask for the part that matters to be copied"
                    " into a smaller file."
                )
            body = await self.text(file)
            read_version = file.content_version
        if body is None:
            return _refuse(f"{file.path}'s contents could not be recovered.")
        total = len(_lines_of(body))
        read = {"path": file.path, "entry": str(file.entry), "version": read_version and str(read_version)}
        if body == "":
            return _ok(f"{file.path} is empty, {as_of}.", lines=0, **read)
        start = _first_line_asked(tool_input)
        if start > total:
            return _refuse(f"{file.path} has only {_count(total, 'line')}.")
        numbered, last_line = _number_lines(body, tool_input)
        return _ok(f"{file.path}, lines {start}-{last_line} of {total}, {as_of}:\n{numbered}", lines=total, **read)

    async def read_file_again(self, tool_input: dict[str, Any], head: str, entry: UUID, version: UUID) -> dict[str, Any]:
        """What `read_file` answered for `tool_input`, from what was kept of
        it (`kept.py`): its first line, and the version it read. By id alone,
        so a file since moved, changed or deleted reads as it did."""
        body = (await self.texts_of(entry, [version])).get(version)
        if body is None:
            return _refuse("That file's contents could not be recovered.")
        numbered, _ = _number_lines(body, tool_input)
        return _ok(f"{head}\n{numbered}")

    async def texts_of(self, entry: UUID, versions: Sequence[UUID]) -> dict[UUID, str]:
        """A file's text at each of `versions`, whichever workspace it is in
        and whatever has become of it since. Read as the person asking: a
        version that was kept beside the file is theirs or is not read."""
        async with self.backend.database.session() as session:
            holder = await session.get(Entry, entry)
            if holder is None:
                return {}
            rebuilt = await reconstruct.reconstruct_filesystem(
                session,
                self.backend.schema.text,
                holder.workspace_id,
                [Versions(id=entry, content_version=version) for version in versions],
                Reader(user=self.user_id),
            )
        return {
            version: one.content.content
            for version, one in zip(versions, rebuilt)
            if isinstance(one.content, TextBody)
        }

    async def find_saved_text(self, entry: UUID, text: str) -> kept.SavedText | None:
        """Which saved version of a file `text` has in it, and where. Looked
        for among the version the question was asked with, which may be a
        draft, and the newest few: an answer ends moments after its tools."""
        asked_with = {file.entry: file.content_version for file in (await self.student_files()).files.values()}
        async with self.backend.database.session() as session:
            newest = await session.exec(
                select(TextContent.id)
                .where(col(TextContent.entry_id) == entry)
                .order_by(col(TextContent.position).desc())
                .limit(MOST_VERSIONS_COMPARED)
            )
            versions = [version for version in (asked_with.get(entry), *newest) if version is not None]
        best: kept.SavedText | None = None
        # One at a time: the first or second is nearly always it, and each
        # is folded from the file's whole history.
        for version in versions:
            body = (await self.texts_of(entry, [version])).get(version, "")
            found = kept.find_text(version, body, text)
            if found is not None and found.length == len(body):
                return found
            if found is not None and (best is None or found.length > best.length):
                best = found
        return best

    async def search_files(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`search_files`: path:line: text for each matching line."""
        if not await self._may_read():
            return _refuse(NO_ACCESS)
        pattern = str(tool_input.get("pattern") or "")
        if pattern == "":
            return _refuse("Give a pattern to search for.")
        flags = regex.IGNORECASE if tool_input.get("ignore_case") else 0
        try:
            matcher = regex.compile(pattern if tool_input.get("regex") else re.escape(pattern), flags)
        except regex.error as reason:
            return _refuse(f"That is not a regular expression Python can read: {reason}.")
        seconds_left = LONGEST_SEARCH_SECONDS
        glob = str(tool_input.get("path_glob") or "").strip()
        if glob.startswith("/"):
            # Up to the first wildcard: `/activities/week-2/*` opens that activity.
            self.open(re.split(r"[*?\[]", glob, maxsplit=1)[0].rstrip("/"))

        files = await self.all_files()
        matches: list[str] = []
        files_matching = 0
        too_large: list[str] = []
        for path in sorted(files.files):
            if glob and not _matches_glob(path, glob):
                continue
            file = files.files[path]
            if file.content is None or file.content.kind != "text":
                continue
            if file.content.size > MOST_BYTES_READ:
                too_large.append(path)
                continue
            body = await self.text(file)
            if not body:
                continue
            started = time.monotonic()
            try:
                found = await asyncio.to_thread(_matching_lines, matcher, body, started + seconds_left)
            except TimeoutError:
                return _refuse("That pattern takes too long to match. Search for plain text, or a simpler pattern.")
            seconds_left -= time.monotonic() - started
            for number, line in found[: MOST_MATCHES - len(matches)]:
                excerpt = line if len(line) <= LONGEST_MATCH_SHOWN else line[:LONGEST_MATCH_SHOWN] + "…"
                matches.append(f"{path}:{number}: {excerpt}")
            files_matching += 1 if found else 0
        too_large_note = f"\nNot searched, too large: {', '.join(too_large)}." if too_large else ""
        if not matches:
            return _ok(f"Nothing matches {pattern!r}, {files.as_of}.{too_large_note}", matches=0)
        more = "" if len(matches) < MOST_MATCHES else f" (the first {MOST_MATCHES} shown)"
        return _ok(
            f"Lines matching {pattern!r} in {_count(files_matching, 'file')},"
            f" {files.as_of}{more}:\n" + "\n".join(matches) + too_large_note,
            matches=len(matches),
        )

    async def file_history(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`file_history`: a file's saved versions, newest first."""
        if not await self._may_read():
            return _refuse(NO_ACCESS)
        _, file = await self._find_file(tool_input.get("path"))
        if isinstance(file, str):
            return _refuse(file)
        versions = await self._versions(file)
        if not versions:
            return _ok(f"{file.path} has no saved versions yet: it has never been saved.", versions=0)
        before = _as_int(tool_input.get("before_version"), len(versions) + 1)
        page = [one for one in reversed(versions) if one.number < before][:MOST_VERSIONS_LISTED]
        if not page:
            return _refuse(f"{file.path} has no versions before version {before}.")
        authors: dict[UUID | None, str] = {None: MERGED}
        lines: list[str] = []
        for version in page:
            if version.user_id is not None and version.user_id not in authors:
                authors[version.user_id] = await self.author_label(file.workspace, version.user_id)
            current_note = " -- the one this question sees" if version.content_version == file.content_version else ""
            what = "" if version.kind == "text" else ", not text"
            lines.append(
                f"version {version.number}: saved {_time_before_question(version.saved_at, self.asked_at)} "
                f"by {authors[version.user_id]}, {version.size:,} bytes{what}{current_note}"
            )
        older = page[-1].number - 1
        tail = f"\n(Older versions: file_history with before_version={page[-1].number}.)" if older > 0 else ""
        return _ok(
            f"{file.path}: {_count(len(versions), 'version')}, newest first.\n" + "\n".join(lines) + tail,
            versions=len(versions),
        )

    async def _versions(self, file: _File) -> list[_Version]:
        """Every version the workspace accepted for this file, oldest first
        and numbered from 1. Drafts and refused writes are nobody's version."""
        rows: list[tuple[UUID, datetime, UUID | None, int, Literal["text", "binary"]]] = []
        async with self.backend.database.session() as session:
            for log, kind in ((TextContent, "text"), (BlobContent, "binary")):
                results = await session.exec(
                    select(log.id, log.timestamp, log.user_id, log.size).where(col(log.entry_id) == file.entry)
                )
                rows.extend((row[0], row[1], row[2], row[3], kind) for row in results)  # pyright: ignore[reportArgumentType]
        rows.sort(key=lambda row: (row[1], str(row[0])))
        return [
            _Version(number=index, content_version=row[0], saved_at=row[1], user_id=row[2], size=row[3], kind=row[4])
            for index, row in enumerate(rows, start=1)
        ]

    async def read_run_output(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_run_output`: the latest recorded runs, newest first."""
        if not await self._may_read():
            return _refuse(NO_ACCESS)
        student = await self.student_files()
        run_count = max(1, min(MOST_RUNS, _as_int(tool_input.get("runs"), 1)))
        path = tool_input.get("path")

        query = select(Execution).where(col(Execution.workspace_id) == self.workspace_id)
        if path:
            file = _resolve(student, path, ())
            if isinstance(file, str):
                return _refuse(file)
            query = query.where(col(Execution.entry_id) == file.entry)
        async with self.backend.database.session() as session:
            rows = (
                await session.exec(query.order_by(col(Execution.timestamp).desc()).limit(run_count))
            ).all()
        if not rows:
            where = f" of {path}" if path else ""
            return _ok(f"No runs{where} have been recorded.", runs=0)
        return await self._describe_runs(rows)

    async def read_runs_again(self, execution_ids: Sequence[UUID]) -> dict[str, Any]:
        """What `read_run_output` answered when these were the latest runs."""
        chosen = select(Execution).where(
            col(Execution.workspace_id) == self.workspace_id, col(Execution.id).in_(execution_ids)
        )
        async with self.backend.database.session() as session:
            rows = (await session.exec(chosen.order_by(col(Execution.timestamp).desc()))).all()
        return await self._describe_runs(rows)

    async def _describe_runs(self, rows: Sequence[Execution]) -> dict[str, Any]:
        by_entry = {file.entry: file for file in (await self.student_files()).files.values()}
        async with self.backend.database.session() as session:
            run_versions = await _read_run_versions(session, self.backend.schema, self.workspace_id, rows)
        blocks: list[str] = []
        for number, row in enumerate(rows, start=1):
            file = by_entry.get(row.entry_id)
            name = file.path if file else "a file no longer in the workspace"
            when = _time_before_question(row.timestamp, self.asked_at)
            outcome = "ran without error" if row.ok else "raised an error"
            version = run_versions.get((row.snapshot, row.entry_id), "unknown")
            difference = (
                f" It ran a different version of {name} than the one the student asked about."
                if file and version != "unknown" and version != file.content_version
                else ""
            )
            output = abridge(  # pyright: ignore[reportPrivateUsage]
                _output_text(row.outputs), f"the output of {name}", MOST_OUTPUT_SHOWN
            )
            blocks.append(
                f"Run {number}: {name}, {when}; it {outcome}.{difference}\n"
                + (fence("", output) if output else "(no output)")  # pyright: ignore[reportPrivateUsage]
            )
        return _ok(
            "Newest first.\n\n" + "\n\n".join(blocks), runs=len(rows), execution_ids=[str(row.id) for row in rows]
        )


NO_ACCESS = "The student may no longer read this workspace, so nothing in it can be read."


def _lines_of(body: str) -> list[str]:
    """A text's lines. The end of the last one does not start another."""
    return body.removesuffix("\n").split("\n")


def _first_line_asked(tool_input: Mapping[str, Any]) -> int:
    return max(1, _as_int(tool_input.get("start_line"), 1))


def _matching_lines(matcher: regex.Pattern[str], body: str, deadline: float) -> list[tuple[int, str]]:
    """The lines a pattern matches, with their numbers. Raises `TimeoutError`
    at `deadline` (`time.monotonic`). For a thread of its own: `concurrent`
    lets the server go on answering everybody else, which `re` would not."""
    found: list[tuple[int, str]] = []
    for number, line in enumerate(body.split("\n"), start=1):
        if matcher.search(line, concurrent=True, timeout=max(0.001, deadline - time.monotonic())) is not None:
            found.append((number, line))
    return found


def _number_lines(body: str, tool_input: Mapping[str, Any]) -> tuple[str, int]:
    """The lines a `read_file` asks for, numbered, and the last one given:
    fewer than asked when that is long, and then it says where to read on."""
    lines = _lines_of(body)
    start = _first_line_asked(tool_input)
    end = max(start, min(len(lines), _as_int(tool_input.get("end_line"), len(lines))))
    width = len(str(end))
    numbered: list[str] = []
    characters = 0
    for number in range(start, end + 1):
        line = f"{number:>{width}}\t{lines[number - 1]}"
        characters += len(line) + 1
        if len(numbered) >= MOST_LINES_SHOWN or characters > MOST_CHARACTERS_SHOWN:
            break
        numbered.append(line)
    if not numbered:
        # One line longer than a whole answer: a data file, or a program made small.
        line = lines[start - 1]
        note = f"(Line {start} is {len(line):,} characters long. Only its start is shown.)"
        numbered.append(f"{start:>{width}}\t{line[:MOST_CHARACTERS_SHOWN]}…\n{note}")
    last = start - 1 + len(numbered)
    if last < end:
        numbered.append(f"(Stopped at line {last} to keep this short. Read on with start_line={last + 1}.)")
    return "\n".join(numbered), last


def server_tools(view: TutorView) -> Mapping[str, ServerTool]:
    """The read tools, bound to one question's `TutorView`, by name -- what
    `Generations.start_with_tools` takes as `server`."""
    return {
        "list_files": view.list_files,
        "read_file": view.read_file,
        "search_files": view.search_files,
        "file_history": view.file_history,
        "read_run_output": view.read_run_output,
    }


# -- reading the tree -------------------------------------------------------------------


async def _files_at_snapshot(
    session: AsyncSession,
    schema: Workspaces,
    workspace_id: UUID,
    user_id: UUID,
    snapshot: UUID | None,
) -> _FileSet | None:
    """The files a snapshot the asking person took names, or None if there is
    no such snapshot. A snapshot names files only, so a path's folders are
    the server's as they were at that moment."""
    past = None if snapshot is None else await records.workspace_at(session, schema.tree, workspace_id, snapshot)
    if past is None or past.user_id != user_id:
        return None
    placed = {node.id: (node.name, node.parent) for node in past.nodes}
    folders = {node.id: placed[node.id] for node in past.nodes if node.is_folder}
    named = past.files()
    # Only a file that differed may be somewhere, or gone, by a version the
    # tree does not have.
    differed = [one.model_copy(update={"content_version": None}) for one in named.values() if one.id in past.differences]
    gone: set[UUID] = set()
    if differed:
        for one in await reconstruct.reconstruct_filesystem(session, schema.text, workspace_id, differed, past.reader):
            # Where a version named isn't here (`records`), the file is where
            # the server had it then.
            name, parent = placed.get(one.id, (None, None))
            name = name if "name_version" in one.unresolved_versions else one.name
            parent = parent if "parent_version" in one.unresolved_versions else one.parent
            if one.deleted or name is None:
                gone.add(one.id)
            else:
                placed[one.id] = (name, parent)
    contents = await _content_infos(
        session, workspace_id, past.reader, {(one.id, one.content_version) for one in named.values() if one.content_version}
    )
    files: dict[str, _File] = {}
    for entry, versions in named.items():
        path = None if entry in gone else _path_of(*placed[entry], folders)
        if path is None:
            continue
        version = versions.content_version
        files[path] = _File(
            path=path,
            entry=entry,
            content_version=version,
            content=_Content("text", 0, "text/plain") if version is None else contents.get((entry, version)),
            reader=past.reader,
        )
    return _FileSet(files=files, as_of="as it was when the student asked")


async def text_at(backend: Backend, workspace_id: UUID, path: str) -> str | None:
    """A text file's contents as they are now, by its path in a workspace
    (`TUTOR.md`); None when there is no text file there. Read for the server
    itself, whoever is asking: see `briefing.instructions`."""
    async with backend.database.session() as session:
        current = await _current_files(session, backend.schema, workspace_id, None)
        file = current.files.get(path)
        if file is None or file.content is None or file.content.kind != "text":
            return None
        if file.content_version is None:
            return ""
        [one] = await reconstruct.reconstruct_filesystem(
            session,
            backend.schema.text,
            workspace_id,
            [Versions(id=file.entry, content_version=file.content_version)],
            Reader(),
        )
    return one.content.content if isinstance(one.content, TextBody) else None


async def entries_by_path(
    session: AsyncSession, schema: Workspaces, workspace_id: UUID, paths: Sequence[str]
) -> dict[str, UUID]:
    """The files `paths` name in the workspace now, by path: for the tabs
    behind a question's screen, which it names by path alone
    (`UserQuery.background_tab_paths`). A path that names no file is left out."""
    if not paths:
        return {}
    wanted = set(paths)
    nodes_by_path = place.held_paths(await schema.tree.nodes(session, workspace_id))
    return {
        joined: node.id
        for path, node in nodes_by_path.items()
        if not node.is_folder and (joined := place.join_path(path)) in wanted
    }


async def _current_files(
    session: AsyncSession, schema: Workspaces, workspace_id: UUID, snapshot: UUID | None
) -> _FileSet:
    """The files as they are now: what the workspace has accepted, no drafts."""
    nodes_by_path = place.held_paths(await schema.tree.nodes(session, workspace_id))
    file_nodes = {place.join_path(path): node for path, node in nodes_by_path.items() if not node.is_folder}
    contents = await _content_infos(
        session,
        workspace_id,
        Reader(),
        {(node.id, node.content_version) for node in file_nodes.values() if node.content_version is not None},
    )
    reason = (
        "this question was asked without a snapshot of the files"
        if snapshot is None
        else "the snapshot this question was asked at could not be found"
    )
    return _FileSet(
        files={
            path: _File(
                path=path,
                entry=node.id,
                content_version=node.content_version,
                content=(
                    _Content("text", 0, "text/plain")
                    if node.content_version is None
                    else contents.get((node.id, node.content_version))
                ),
            )
            for path, node in file_nodes.items()
        },
        as_of=f"as it is now ({reason})",
    )


async def _content_infos(
    session: AsyncSession, workspace_id: UUID, reader: Reader, named: set[tuple[UUID, UUID]]
) -> dict[tuple[UUID, UUID], _Content]:
    """What each content version of an entry is to `reader` -- text or bytes,
    and how big -- without reading any of it. `named` and the answer are by
    entry and version.

    Which row a version names is `Reader.reads`, as for the text itself
    (`reconstruct`): what the workspace applied, and of what was kept aside
    (drafts, refused writes) only the reader's own, the oldest of each
    (`refusals.find_kept`). A draft is work that reached nobody, and the tutor
    answering one person must not read another's.
    """
    tokens = {token for _, token in named}
    if not tokens:
        return {}
    applied: dict[UUID, Any] = {}
    for log, digest in ((TextContent, literal(None)), (BlobContent, col(BlobContent.hash))):
        rows = await session.execute(
            select_columns(
                col(log.id), col(log.entry_id), col(log.user_id), col(log.position), col(log.size), col(log.mime),
                digest.label("hash"),
            )
            .join(Entry, col(Entry.id) == col(log.entry_id))
            .where(col(Entry.workspace_id) == workspace_id, col(log.id).in_(tokens))
        )
        applied |= {row.id: row for row in rows}
    kept: dict[tuple[UUID, UUID], Any] = {}
    if reader.user is not None:
        for table, digest in ((RefusedText, literal(None)), (RefusedBlob, col(RefusedBlob.hash))):
            rows = await session.execute(
                select_columns(
                    col(table.transaction), col(table.entry_id), col(table.size), col(table.mime), digest.label("hash")
                )
                .where(
                    col(table.workspace_id) == workspace_id,
                    col(table.user_id) == reader.user,
                    col(table.transaction).in_(tokens),
                )
                .order_by(col(table.timestamp), col(table.id))
            )
            for row in rows:
                kept.setdefault((row.entry_id, row.transaction), row)
    infos: dict[tuple[UUID, UUID], _Content] = {}
    for entry, token in named:
        row = applied.get(token)
        row = reader.reads(row if row is not None and row.entry_id == entry else None, kept.get((entry, token)))
        if row is not None:
            infos[entry, token] = _Content("text" if row.hash is None else "binary", row.size, row.mime, row.hash)
    return infos


async def _read_run_versions(
    session: AsyncSession, schema: Workspaces, workspace_id: UUID, runs: Any
) -> dict[tuple[UUID, UUID], UUID | None]:
    """For each run, the content version of the file it ran, by (snapshot, entry)."""
    versions: dict[tuple[UUID, UUID], UUID | None] = {}
    for snapshot in {row.snapshot for row in runs}:
        past = await records.workspace_at(session, schema.tree, workspace_id, snapshot)
        if past is not None:
            versions |= {(snapshot, entry): one.content_version for entry, one in past.files().items()}
    return versions


def _path_of(
    name: str, parent: UUID | None, folders: Mapping[UUID, tuple[str, UUID | None]]
) -> str | None:
    """A file's path, walked up through the folders. None when a folder on the
    way is unknown, or the walk goes round in a circle."""
    parts = [name]
    ancestors: set[UUID] = set()
    at = parent
    while at is not None:
        if at in ancestors or at not in folders:
            return None
        ancestors.add(at)
        folder, at = folders[at]
        parts.append(folder)
    return "/".join(reversed(parts))


# -- small things -----------------------------------------------------------------------


def _resolve(files: _FileSet, raw_path: Any, roots: Sequence[str] = ()) -> _File | str:
    """The file a model's path names, or why there is none.

    Forgiving where it costs nothing: `./main.py` and `/main.py` are
    `main.py`, and a path that ends one file's path names that file
    (`util.py` for `src/util.py`) when exactly one does. A path starting with
    one of `roots` (`/course`) is in that folder, not the workspace, and
    must be whole; without its slash (`course/README.md`) it is the folder's
    only when the student has no such file.
    """
    target = unicodedata.normalize("NFC", str(raw_path or "")).strip()
    while target.startswith("./"):
        target = target[2:]
    in_folder = target.startswith("/") and "/" + target.strip("/").split("/")[0] in roots
    target = ("/" if in_folder else "") + target.strip("/")
    if target in ("", "/"):
        return "Give a file's path."
    if target in files.files:
        return files.files[target]
    inside = [path for path in files.files if path.startswith(target + "/")]
    if inside:
        return f"{target} is a folder. It holds: {', '.join(sorted(inside)[:30])}."
    if not in_folder and "/" + target in files.files and target.split("/")[0] in [root[1:] for root in roots]:
        return files.files["/" + target]
    ending = [
        path for path in files.files if path.endswith("/" + target) and not (path.startswith("/") or in_folder)
    ]
    if len(ending) == 1:
        return files.files[ending[0]]
    if ending:
        return f"More than one file is called that: {', '.join(sorted(ending))}. Give the whole path."
    if in_folder:
        root = "/" + target.strip("/").split("/")[0]
        paths_in_root = sorted(path for path in files.files if path.startswith(root + "/"))
        return f"There is no file {target}." + (
            f" {root} holds: {', '.join(paths_in_root[:30])}{'…' if len(paths_in_root) > 30 else ''}."
            if paths_in_root
            else f" {root} is empty."
        )
    student_paths = sorted(path for path in files.files if not path.startswith("/"))
    some = student_paths[:30]
    return (
        f"There is no file {target} in the workspace, {files.as_of}."
        + (f" Its files: {', '.join(some)}{'…' if len(student_paths) > 30 else ''}." if some else "")
    )


def _listing_line(file: _File) -> str:
    if file.content is None:
        return f"{file.path}  ({NOT_ARRIVED})"
    if file.content.kind == "text":
        return f"{file.path}  ({file.content.size:,} bytes)"
    return f"{file.path}  ({file.content.mime}, {file.content.size:,} bytes, not text)"


def _count(number: int, noun: str) -> str:
    return f"{number} {noun}{'' if number == 1 else 's'}"


def _matches_glob(path: str, glob: str) -> bool:
    """Whether a path matches: the whole path, or -- for a glob with no folder
    in it -- the file's name, so `*.py` finds `src/util.py` too."""
    if fnmatch.fnmatchcase(path, glob):
        return True
    return "/" not in glob and fnmatch.fnmatchcase(path.rsplit("/", 1)[-1], glob)


def _as_int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")

_HELD = "application/vnd.wsfs.asset+json"
"""Where an output says which of its bytes are the workspace's rather than its
own: `ASSET_MIME` in the frontend's `editors/notebook/outputs.ts`."""


def _output_text(outputs: Any) -> str:
    """A run's outputs (the kernel's, Jupyter-shaped) as the text a person saw:
    what was printed, results as plain text, an error as its traceback. The
    same text whether each printed line is an output, as in older runs, or
    they are joined, and whether a plot is in the run or held beside it."""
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
            holding = data.get(_HELD)
            if isinstance(holding, dict) and holding.get("plain") == "added":
                plain = None  # written by whoever held the bytes, not by the program
                data = [*(mime for mime in data if mime not in (_HELD, "text/plain")), *(holding.get("held") or ())]
            if plain is not None:
                lines.append("".join(plain) if isinstance(plain, list) else str(plain))
            else:
                lines.append(f"({', '.join(data)} output, not text)")
        else:
            lines.append(repr(output))
    return _ANSI.sub("", "\n".join(line.rstrip("\n") for line in lines)).strip()


def _time_before_question(at: datetime, asked_at: datetime | None) -> str:
    """When something happened, said against when the question was asked."""
    if asked_at is None:
        return f"at {at:%Y-%m-%d %H:%M} UTC"
    seconds = (asked_at - at).total_seconds()
    if abs(seconds) < 60:
        return "moments before the question was asked" if seconds >= 0 else "moments after the question was asked"
    minutes = round(abs(seconds) / 60)
    side = "before" if seconds >= 0 else "after"
    if minutes < 120:
        return f"{minutes} minute{'s' if minutes != 1 else ''} {side} the question was asked"
    span = f"{round(minutes / 60)} hours" if minutes < 48 * 60 else f"{round(minutes / (24 * 60))} days"
    return f"{span} {side} the question was asked, on {at:%Y-%m-%d}"
