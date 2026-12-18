"""Where the person is when they ask, and how the tutor fetches the rest.

A QUESTION CARRIES A SLIM PICTURE OF WHERE THE PERSON IS, a few hundred
tokens (`describe_screen`):
- their files, as the snapshot the question was asked at has them: each
  one's path and size, and its first line when that says what it is;
- every file on their screen (`UserQuery.files_on_screen`), side-by-side
  panels included, the focused one first, each with a line: for a text
  file, what its editor shows of it (the lines in view, the cursor, a
  selection: `EditorView.visible_region`) and how its latest run ended; for
  a whiteboard or a structured document, what it is and how big;
- the files open in tabs behind those, named only.

NOT WHAT IS IN THEM, unless it is small. The tutor fetches that with tools,
when it needs it, and every one of them answers as the person had it when
they asked:
- a file's text: `read_file` (`workspace.py`), which shows an image file as
  the picture it is;
- a document's description in words and its JSON text: `read_document`;
- a board's items: `read_board`;
- the picture of a board or a document's editor taken when they asked:
  either of those two, with `picture: true`.

MORE THAN ONE BOARD OR DOCUMENT CAN BE ON SCREEN, side by side, and each is
listed. A tool that acts on one takes its path as `file_path`; with none, it
means the only one of its kind on screen, else the focused one if it is of
that kind, and otherwise it fails, naming the ones it could mean
(`resolve_file_path`). The browser resolves its tools' `file_path` the same
way (`frontend/src/lib/tutor/screen-files.ts`), so a server read and a
browser change named alike reach the same file.

SMALL BOARDS AND DOCUMENTS GO WHOLE (`select_up_front`, `MOST_UP_FRONT`): the
focused one first, then the rest in screen order, each goes with the
question exactly as `read_board` or `read_document` would answer while it
fits in what is left of one shared budget; the rest are a line each, read on
request. A board with handwriting on it brings its picture
(`MOST_PICTURES_UP_FRONT` at most), the only place handwriting can be read.
Fetching costs a round, and a round sends the whole prompt again; nearly
every question asked with a board or a document on screen reads it. What
goes with the question is said to be there, so the tutor does not read it
again.

THE PICTURES ARE STILL TAKEN WHEN THE PERSON ASKS. The browser draws each
board or editor on screen, stores the PNG as one of the workspace's loose
blobs (named by its sha256, so the same picture is stored once) and names it
in the question (`EditorView.picture_sha256`). The model is given it with
the question when the board holds handwriting, and otherwise only when it
calls the tool that shows it. So nothing the person saw is lost, and a
question that does not need the picture does not pay for it. The boards'
items and the documents' text and description come with the question too, as
they were on screen, and wait here for the tools (`ScreenContents`): the
person may go on working, or close the tab, while the tutor thinks.

ONE PLACE DECIDES WHAT GOES UP FRONT: `build_up_front_context`, by the rule
in `select_up_front`. Beside it are the slim picture and the listing of the
tutor's other folders (`mounts.listing`). Whatever chooses otherwise -- a
small model that guesses what the answer will need, say -- replaces
`select_up_front`, and has everything the tools can fetch to choose from
(`ScreenContents`).

The tools that act on a board or a document (`board.py`, `document.py`) are
offered whenever one of that kind is on screen, and so are `read_board` and
`read_document`, whatever went up front.
"""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, replace
from typing import Any, Mapping, Sequence
from uuid import UUID

from sqlmodel import col, select

from wsfs.backend import Backend
from wsfs.main import is_blob_referenced
from wsfs.models import Execution

from . import board, document, mounts
from . import tutor as tutoring
from . import workspace as workspace_kit
from .contract import ScreenFile, UserQuery


MOST_FILES_LISTED = 60
"""How many of the workspace's files a question lists. Past it, it says how
many more there are, and `list_files` lists every one."""

MOST_BYTES_DESCRIBED = 100_000
"""A text file larger than this is listed by its size alone: its first line
is not worth reading the whole of it for."""

MOST_UP_FRONT = 8_000
"""The most characters of boards' items and documents' descriptions and
text that go with the question whole, all of those on screen together: what
`read_board` or `read_document` would answer for each. That is about 3,000
tokens of a board's or a deck's JSON as gemini-3.8-flash counts it (2.6
characters a token, measured), nearer 2,000 of prose. The focused one is
offered it first, then the rest in screen order; each that fits in what is
left goes whole, and the question says of the others what they are and how
big, for the tutor to read if it needs to.

WHY THIS SIZE. Reading costs a round, and a round sends the whole prompt
again: with gemini-3.8-flash, the round that read a small board re-sent
about 8,000 tokens, 2,200 of them not from the provider's cache, for a few
hundred tokens of items, and nearly every question asked with a board or a
document on screen read it. Sent with the question, one this size saves that
round whenever it is needed, and costs a question that does not need it
less than half of one. Much larger, and every question pays for all of it,
while a read round comes mostly from the cache: a 60-card deck (8,200
tokens) cost a question that read it the same in tokens not from the cache
as sending it whole, and one that did not need it half.

SHARED, NOT EACH: two boards side by side cost what one large one would, so
a question is never sent more than this whatever is on screen."""

MOST_PICTURES_UP_FRONT = 2
"""How many boards' pictures go with a question: the focused board's first.
A picture costs about as much however much is drawn on it, and is sent only
for a board with handwriting; a third waits for `read_board`."""

ONLY_IN_THE_PICTURE = frozenset({"ink"})
"""Kinds of board item whose content only the picture shows: handwriting.
A board holding one has its picture sent with the question."""

CODE = "code"
"""`EditorView.kind` of a file in the text editor: read at the snapshot."""

BOARD = "board"
"""`EditorView.kind` of a whiteboard."""


def is_board(file: ScreenFile) -> bool:
    """Whether `file` is a whiteboard on screen."""
    return file.editor.kind == BOARD


def is_document(file: ScreenFile) -> bool:
    """Whether `file` is a structured document on screen: neither the text
    editor's nor a board."""
    return file.editor.kind not in (CODE, BOARD)


def board_summary(file: ScreenFile) -> dict[str, Any]:
    """A board's items as its editor sent them (`EditorView.model_text`), or
    an empty board when there are none to read."""
    try:
        summary = json.loads(file.editor.model_text or "{}")
    except ValueError:
        return {}
    return summary if isinstance(summary, dict) else {}


def _items(file: ScreenFile) -> list[Any]:
    items = board_summary(file).get("items")
    return items if isinstance(items, list) else []


@dataclass(frozen=True)
class UpFrontContext:
    """What goes with a question, beside what was asked: words, and the
    pictures the model is shown with them."""

    text: str
    images: tuple[tutoring.Image, ...] = ()


@dataclass(frozen=True)
class UpFrontSelection:
    """Which boards and documents on screen go with a question whole, and
    which boards' pictures go with it, by path, the focused one first: the
    rest is read with the tools. `select_up_front` decides it;
    `build_up_front_context` sends it."""

    whole_paths: tuple[str, ...] = ()
    """Boards whose every item, and documents whose words and JSON text, go
    with the question: what `read_board` or `read_document` answers."""
    picture_paths: tuple[str, ...] = ()
    """Boards whose picture taken when they asked goes with the question."""


NOTHING_UP_FRONT = UpFrontSelection()
"""Nothing goes whole: each board or document is a line, and the tools read
it."""


def resolve_file_path(
    paths: Sequence[str], noun: str, file_path: Any, focused_path: str | None
) -> tuple[str | None, str]:
    """The path of the board or document a tool means, among `paths` (those
    of its kind on screen, in screen order), or why there is none: `(path,
    "")` or `(None, why)`.

    Named (`file_path`): that one, by its whole path or, when exactly one
    matches, by the end of it (`deck.cards` for `week-1/deck.cards`). Not
    named: the only one on screen, else the focused one if it is of this
    kind; otherwise none, naming the ones it could be.

    THE BROWSER RESOLVES THE SAME WAY, with the same words
    (`resolveFilePath` in `frontend/src/lib/tutor/screen-files.ts`): a read
    here and a change there, named alike, reach the same file."""
    path_list = ", ".join(paths)
    if not paths:
        return None, f"No {noun} is on their screen."
    name = str(file_path or "").strip()
    while name.startswith("./"):
        name = name[2:]
    name = name.strip("/")
    if not name:
        if len(paths) == 1:
            return paths[0], ""
        if focused_path in paths:
            return focused_path, ""
        return None, f"More than one {noun} is on their screen: {path_list}. Name the one you mean with file_path."
    if name in paths:
        return name, ""
    ending = [path for path in paths if path.endswith("/" + name)]
    if len(ending) == 1:
        return ending[0], ""
    if ending:
        return None, f"More than one {noun} on their screen is called {name}: {', '.join(ending)}. Give its whole path as file_path."
    return None, f"{name} is not a {noun} on their screen. On their screen: {path_list}."


@dataclass(frozen=True)
class ScreenContents:
    """What one question carried of the boards and documents on screen,
    held for the tools that fetch it: `read_board` and `read_document`.

    The pictures are named, not held: a tool's result names one by its
    sha256, and the tool loop shows it to the model only once it is sure the
    workspace holds it (`briefing.Briefing.pictures`)."""

    files: tuple[ScreenFile, ...] = ()
    """The boards and documents on screen, in screen order, each once."""
    focused_path: str | None = None
    """The panel the person last worked in (`UserQuery.focused_path`)."""

    @classmethod
    def from_query(cls, query: UserQuery) -> ScreenContents:
        """What `query` carried: every board and structured document on its
        screen. Text files are read at the snapshot instead."""
        files: dict[UUID, ScreenFile] = {}
        for file in query.files_on_screen:
            if file.editor.kind != CODE:
                files.setdefault(file.entry, file)
        return cls(files=tuple(files.values()), focused_path=(query.focused_path or "").strip() or None)

    @property
    def boards(self) -> tuple[ScreenFile, ...]:
        return tuple(file for file in self.files if is_board(file))

    @property
    def documents(self) -> tuple[ScreenFile, ...]:
        return tuple(file for file in self.files if is_document(file))

    def in_focus_order(self) -> list[ScreenFile]:
        """The boards and documents, the focused one first, then the rest
        in screen order: the order they are offered what goes up front."""
        return sorted(self.files, key=lambda file: file.path != self.focused_path)

    def find(self, path: str) -> ScreenFile | None:
        return next((file for file in self.files if file.path == path), None)

    def text_of(self, file: ScreenFile) -> str:
        """A board's items, or a document in words and as its JSON text, as
        `read_board` or `read_document` answers with them."""
        if is_board(file):
            return board.describe_board(file.path, board_summary(file))
        return document.describe_document(
            file.path, file.editor.kind, file.editor.model_text or "", file.editor.description or ""
        )

    def server_tools(self) -> dict[str, tutoring.ServerTool]:
        """The reads this question can answer, by name."""
        tools: dict[str, tutoring.ServerTool] = {}
        if self.boards:
            tools["read_board"] = self.read_board
        if self.documents:
            tools["read_document"] = self.read_document
        return tools

    def read_board(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_board`: every item on the board `file_path` names as it was
        when they asked, and the picture taken then when it is asked for."""
        path, why = resolve_file_path(
            [one.path for one in self.boards], "whiteboard", tool_input.get("file_path"), self.focused_path
        )
        file = self.find(path) if path is not None else None
        if file is None:
            return _refuse(why)
        return _add_picture(
            self.text_of(file),
            file.editor.picture_sha256,
            bool(tool_input.get("picture")),
            "the whole board",
            "the board was empty",
        )

    def read_document(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_document`: the document `file_path` names as it was when
        they asked, in words and as its JSON text, and the picture taken then
        when it is asked for."""
        path, why = resolve_file_path(
            [one.path for one in self.documents], "document", tool_input.get("file_path"), self.focused_path
        )
        file = self.find(path) if path is not None else None
        if file is None:
            return _refuse(why)
        return _add_picture(
            self.text_of(file),
            file.editor.picture_sha256,
            bool(tool_input.get("picture")),
            "their editor",
            "it could not be drawn",
        )


def select_up_front(contents: ScreenContents) -> UpFrontSelection:
    """THE RULE for what goes with a question whole. The focused board or
    document first, then the rest in screen order: each whose items, or
    whose description and text, come to no more than what is left of
    `MOST_UP_FRONT` characters as its read tool would answer goes whole, and
    takes that much of it. An empty board goes as its line. And the picture
    of each board that holds handwriting (`ONLY_IN_THE_PICTURE`), whatever
    its size, since the picture is all that shows it and costs the same
    however much is drawn -- `MOST_PICTURES_UP_FRONT` of them at most. A
    document's picture, and the picture of a board without handwriting,
    wait for the read tools.

    Only what the question carried decides it, so a model that guesses
    what an answer will need can take its place."""
    characters_left = MOST_UP_FRONT
    whole: list[str] = []
    pictures: list[str] = []
    for file in contents.in_focus_order():
        items = _items(file) if is_board(file) else None
        if items is None or items:
            size = len(contents.text_of(file))
            if size <= characters_left:
                whole.append(file.path)
                characters_left -= size
        if (
            items
            and file.editor.picture_sha256 is not None
            and len(pictures) < MOST_PICTURES_UP_FRONT
            and any(isinstance(item, dict) and item.get("type") in ONLY_IN_THE_PICTURE for item in items)
        ):
            pictures.append(file.path)
    return UpFrontSelection(whole_paths=tuple(whole), picture_paths=tuple(pictures))


async def build_up_front_context(
    view: workspace_kit.TutorView,
    query: UserQuery,
    folders: Sequence[mounts.Mount] = (),
    starter_metadata: Mapping[str, str] | None = None,
) -> UpFrontContext:
    """THE ONE PLACE THAT DECIDES what goes with a question: where the
    person is (`describe_screen`), what `select_up_front` sends whole of the
    boards and documents on screen, then the tutor's other folders
    (`mounts.listing`). Everything else waits for a tool. See the module's
    docstring."""
    contents = ScreenContents.from_query(query)
    selection = select_up_front(contents)
    images: list[tutoring.Image] = []
    picture_paths: list[str] = []
    for path in selection.picture_paths:
        file = contents.find(path)
        digest = file.editor.picture_sha256 if file is not None else None
        image = (
            await load_owned_picture(view.backend, [view.workspace_id], digest, f"{path}, as they asked")
            if digest is not None
            else None
        )
        if image is not None:
            images.append(image)
            picture_paths.append(path)
    selection = replace(selection, picture_paths=tuple(picture_paths))
    parts = [await describe_screen(view, query, starter_metadata, selection)]
    for path in selection.whole_paths:
        file = contents.find(path)
        if file is None:
            continue
        heading = (
            f"[Everything on the board {path}, as read_board gives it.]"
            if is_board(file)
            else f"[The document {path}, as read_document gives it.]"
        )
        parts.append(f"{heading}\n{contents.text_of(file)}")
    if folders:
        parts.append(await mounts.listing(view, list(folders)))
    return UpFrontContext(text="\n\n".join(part for part in parts if part), images=tuple(images))


async def describe_screen(
    view: workspace_kit.TutorView,
    query: UserQuery,
    starter_metadata: Mapping[str, str] | None = None,
    selection: UpFrontSelection = NOTHING_UP_FRONT,
) -> str:
    """Where the person is, in a few lines: their files, the ones on screen
    -- the focused one first -- each with a line about it, and the ones open
    in tabs behind. A starter file whose settings show a markdown file above
    it (`starter_metadata`: its path in the work, to that file's path) says
    that file's path, for the tutor to read. A board's or a document's line
    says what goes with the question whole (`selection`), and names the
    file for its read tool when more than one of its kind is on screen.

    THE CURRENT QUESTION'S ONLY. What a past turn contributes is what was
    said, and what its tools read (`tutor._replay`)."""
    student = await view.student_files()
    by_entry = {file.entry: file for file in student.files.values()}
    runs = await _read_runs(view, query)
    contents = ScreenContents.from_query(query)
    several_boards, several_documents = len(contents.boards) > 1, len(contents.documents) > 1
    lines = ["[Where they are, as they asked. Read what you need with your tools.]"]
    lines.extend(await _list_files(view, student))

    screen_lines: list[tuple[str, str]] = []
    entries: set[UUID] = set()
    for file in query.files_on_screen:
        if file.entry in entries:
            continue
        entries.add(file.entry)
        if is_board(file):
            line = _describe_board(file, selection, several_boards)
        elif is_document(file):
            line = _describe_document(file, selection, several_documents)
        else:
            line = await _describe_text_file(view, file, by_entry.get(file.entry), starter_metadata or {})
        screen_lines.append((file.path, line + _describe_runs(file, runs)))
    focused_path = (query.focused_path or "").strip()
    screen_lines.sort(key=lambda one: one[0] != focused_path)
    if screen_lines:
        lines.append("On their screen (read_file reads these as they had them; read_run_output, what their runs printed):")
        lines.extend(
            line.replace(f"- {path}", f"- {path} (focused)", 1) if path == focused_path else line for path, line in screen_lines
        )
    else:
        lines.append("Nothing of theirs is open on their screen.")
    on_screen = {path for path, _ in screen_lines}
    behind = [path for path in dict.fromkeys(query.background_tab_paths) if path not in on_screen]
    if behind:
        lines.append(
            "Open in tabs behind those: " + ", ".join(f"{path} (focused)" if path == focused_path else path for path in behind)
        )
    return "\n".join(lines)


async def _list_files(view: workspace_kit.TutorView, student: Any) -> list[str]:
    """The workspace's files, as `list_files` lists them, with each text
    file's first line when it says something: the way the tutor's other
    folders are listed (`mounts.listing`). Not a file of JSON, a document's
    or a board's, whose first line is what it holds rather than what it
    is."""
    paths = sorted(student.files)
    if not paths:
        return [f"The workspace has no files, {student.as_of}."]
    lines = [f"The workspace {student.as_of}: {_count(len(paths), 'file')}."]
    for path in paths[:MOST_FILES_LISTED]:
        file = student.files[path]
        line = f"  {workspace_kit._listing_line(file)}"  # pyright: ignore[reportPrivateUsage]
        if file.content is not None and file.content.kind == "text" and 0 < file.content.size <= MOST_BYTES_DESCRIBED:
            body = await view.text(file)
            first = mounts.describe_file(body) if body and not body.lstrip().startswith(("{", "[")) else ""
            if re.search(r"\w", first) and first != "(empty)":
                line += f" -- {first}"
        lines.append(line)
    if len(paths) > MOST_FILES_LISTED:
        lines.append(f"  …and {len(paths) - MOST_FILES_LISTED} more: list_files lists them all.")
    return lines


async def _describe_text_file(
    view: workspace_kit.TutorView,
    file: ScreenFile,
    stored_file: Any,
    starter_metadata: Mapping[str, str],
) -> str:
    """A file in the text editor, in a line: its size and what its editor
    shows of it. `stored_file` is the file as the snapshot has it."""
    region = (file.editor.visible_region or "").strip()
    view_note = f" -- {region}" if region else ""
    metadata = starter_metadata.get(file.path)
    if metadata is not None:
        view_note = f" (its metadata, shown above it: {metadata}){view_note}"
    content = stored_file.content if stored_file is not None else None
    if content is None:
        return f"- {file.path}{view_note}"
    if content.kind == "text":
        body = await view.text(stored_file)
        count = len(body.splitlines()) if body is not None else 0
        return f"- {file.path}, {_count(count, 'line')}{view_note}"
    if content.mime in tutoring.IMAGE_MIMES:
        return f"- {file.path}, a picture ({content.mime}): read_file shows it to you{view_note}"
    return f"- {file.path} ({content.mime}, not text){view_note}"


def _describe_runs(file: ScreenFile, runs: Mapping[UUID, Execution]) -> str:
    """How the latest run a file's terminal shows ended, on a line of its
    own; nothing for a file with none."""
    terminal_runs = [runs[execution] for execution in file.editor.execution_ids if execution in runs]
    if not terminal_runs:
        return ""
    latest = max(terminal_runs, key=lambda run: run.timestamp)
    outcome = (
        f"raised: {tutoring._last_line(tutoring._outputs(latest.outputs))}"  # pyright: ignore[reportPrivateUsage]
        if not latest.ok
        else "ran without error"
    )
    return f"\n  its terminal shows {_count(len(terminal_runs), 'run')}; the latest {outcome}"


def _read_call(tool: str, file: ScreenFile, named: bool, picture: bool = False) -> str:
    """How to call a read tool for `file`: naming it when another of its
    kind is on screen, and asking for the picture when `picture`."""
    arguments = [f'file_path "{file.path}"'] if named else []
    if picture:
        arguments.append("picture: true")
    return tool + (" with " + " and ".join(arguments) if arguments else "")


def _describe_document(file: ScreenFile, selection: UpFrontSelection, named: bool) -> str:
    """A structured document on screen: what it is and how big, and where
    to read it -- naming it for `read_document` when another is on screen."""
    summary = document.brief(file.editor.kind, file.editor.model_text or "", file.editor.description or "")
    line = f"- {file.path}, {summary}. "
    if file.path in selection.whole_paths:
        return line + (
            "It is below, in words and as its JSON, as they had it; "
            f"{_read_call('read_document', file, named, picture=True)} shows the picture of their editor then."
        )
    return line + (
        f"{_read_call('read_document', file, named)} reads it as they had it, in words and as its JSON; "
        "with picture: true, also the picture of their editor then."
    )


def _describe_board(file: ScreenFile, selection: UpFrontSelection, named: bool) -> str:
    """A whiteboard on screen: how many items of each kind are on it, and
    where to read them and see it -- naming it for `read_board` when another
    board is on screen."""
    summary = board.brief(board_summary(file))
    if summary == "empty":
        return f"- {file.path}, a whiteboard, empty."
    whole = file.path in selection.whole_paths
    items = (
        "Everything on it is below, as they had it"
        if whole
        else f"{_read_call('read_board', file, named)} reads them as they had them"
    )
    if file.path in selection.picture_paths:
        picture = "the picture of the board taken when they asked is with this question"
    elif whole:
        picture = f"{_read_call('read_board', file, named, picture=True)} shows the picture of the board then"
    else:
        picture = "with picture: true, also the picture of the board then"
    return f"- {file.path}, a whiteboard, {summary}. {items}; {picture}."


async def _read_runs(view: workspace_kit.TutorView, query: UserQuery) -> dict[UUID, Execution]:
    """The runs the question names, by id: only this workspace's."""
    execution_ids = {one for file in query.files_on_screen for one in file.editor.execution_ids}
    if not execution_ids:
        return {}
    async with view.backend.database.session() as session:
        rows = (
            await session.exec(
                select(Execution).where(
                    col(Execution.id).in_(execution_ids),
                    col(Execution.workspace_id) == view.workspace_id,
                )
            )
        ).all()
    return {row.id: row for row in rows}


async def load_owned_picture(
    backend: Backend, holders: Sequence[UUID], digest: str, name: str | None = None
) -> tutoring.Image | None:
    """A picture one of `holders` holds, fitted for a model -- or nothing.
    Named `name` for the model (`Image n: <name>`), else by its digest."""
    async with backend.database.session() as session:
        for holder in holders:
            if await is_blob_referenced(backend, session, holder, digest):
                break
        else:
            return None
    if not await backend.blobs.holds(digest):
        return None
    return await asyncio.to_thread(
        tutoring.fit_image, name or f"{digest[:12]}.png", "image/png", await backend.blobs.read(digest)
    )


def _add_picture(text: str, digest: str | None, wanted: bool, of: str, why_none: str) -> dict[str, Any]:
    """A read's result, with the picture taken when they asked if it was
    asked for and there is one."""
    if not wanted:
        return {"ok": True, "text": text, "images": [], "data": None}
    if digest is None:
        return {"ok": True, "text": f"{text}\nNo picture was taken when they asked: {why_none}.", "images": [], "data": None}
    return {
        "ok": True,
        "text": f"{text}\nThe picture of {of}, taken when they asked, is with this.",
        "images": [digest],
        "data": None,
    }


def _refuse(text: str) -> dict[str, Any]:
    return {"ok": False, "text": text, "images": [], "data": None}


def _count(number: int, noun: str) -> str:
    return f"{number} {noun}{'' if number == 1 else 's'}"
