"""Where the person is when they ask, and how the tutor fetches the rest.

A QUESTION CARRIES A SLIM PICTURE OF WHERE THE PERSON IS, a few hundred
tokens (`where`):
- their files, as the snapshot the question was asked at has them: each
  one's path and size, and its first line when that says what it is;
- which files are open, and which one is in front;
- for each one on screen, a line: what its editor shows of it (the lines in
  view, the cursor, a selection: `Attaching.seen`), how its latest run
  ended; for a whiteboard or a structured document, what it is and how big.

NOT WHAT IS IN THEM, unless it is small. The tutor fetches that with tools,
when it needs it, and every one of them answers as the person had it when
they asked:
- a file's text: `read_file` (`workspace.py`), which shows an image file as
  the picture it is;
- a document's description in words and its JSON text: `read_document`;
- a board's items: `read_board`;
- the picture of the board or the document taken when they asked: either
  of those two, with `picture: true`.

A SMALL BOARD OR DOCUMENT GOES WHOLE (`chosen`, `MOST_UP_FRONT`): its items,
or its description and text, go with the question exactly as `read_board`
or `read_document` would answer, and a board with handwriting on it brings
its picture, which is the only place handwriting can be read. Fetching costs
a round, and a round sends the whole prompt again; nearly every question
asked with a board or a document open reads it. A large one stays a line,
read on request. What goes with the question is said to be there, so the
tutor does not read it again.

THE PICTURES ARE STILL TAKEN WHEN THE PERSON ASKS. The browser draws the
board or the editor, stores the PNG as one of the workspace's loose blobs
(named by its sha256, so the same picture is stored once) and names it in
the question (`BoardShown.picture`, `DocumentShown.picture`). The model is
given it with the question when the board holds handwriting, and otherwise
only when it calls the tool that shows it. So nothing the person saw is
lost, and a question that does not need the picture does not pay for it.
The board's items and the document's text and description come with the
question too, as they were on screen, and wait here for the tools: the
person may go on working, or close the tab, while the tutor thinks.

ONE PLACE DECIDES WHAT GOES UP FRONT: `up_front`, by the rule in `chosen`.
Beside it are the slim picture and the listing of the tutor's other folders
(`mounts.listing`). Whatever chooses otherwise -- a small model that
guesses what the answer will need, say -- replaces `chosen`, and has
everything the tools can fetch to choose from (`Carried`).

The tools that act on a board or a document (`board.py`, `document.py`) are
offered whenever one is on screen, as before, and so are `read_board` and
`read_document`, whatever went up front.
"""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass, replace
from typing import Any, Mapping, Sequence
from uuid import UUID

from sqlmodel import col, select

from wsfs.backend import Backend
from wsfs.main import referenced_by
from wsfs.models import Execution

from . import board, document, mounts
from . import tutor as tutoring
from . import workspace as workspace_kit
from .contract import Asking, BoardShown, DocumentShown


MOST_FILES_LISTED = 60
"""How many of the workspace's files a question lists. Past it, it says how
many more there are, and `list_files` lists every one."""

MOST_BYTES_DESCRIBED = 100_000
"""A text file larger than this is listed by its size alone: its first line
is not worth reading the whole of it for."""

MOST_UP_FRONT = 8_000
"""The most characters of a board's items, or of a document's description
and text, that go with the question whole: what `read_board` or
`read_document` would answer. That is about 3,000 tokens of a board's or a
deck's JSON as gemini-3.8-flash counts it (2.6 characters a token,
measured), nearer 2,000 of prose. Past it, the question says what it is and
how big, and the tutor reads it if it needs to.

WHY THIS SIZE. Reading costs a round, and a round sends the whole prompt
again: with gemini-3.8-flash, the round that read a small board re-sent
about 8,000 tokens, 2,200 of them not from the provider's cache, for a few
hundred tokens of items, and nearly every question asked with a board or a
document open read it. Sent with the question, one this size saves that
round whenever it is needed, and costs a question that does not need it
less than half of one. Much larger, and every question pays for all of it,
while a read round comes mostly from the cache: a 60-card deck (8,200
tokens) cost a question that read it the same in tokens not from the cache
as sending it whole, and one that did not need it half.
"""

ONLY_IN_THE_PICTURE = frozenset({"ink"})
"""Kinds of board item whose content only the picture shows: handwriting.
A board holding one has its picture sent with the question."""


@dataclass(frozen=True)
class UpFront:
    """What goes with a question, beside what was asked: words, and the
    pictures the model is shown with them."""

    text: str
    images: tuple[tutoring.Image, ...] = ()


@dataclass(frozen=True)
class Chosen:
    """What goes with a question whole, beside where the person is: the
    rest is read with the tools. `chosen` decides it; `up_front` sends it."""

    board_items: bool = False
    """Every item on the board: what `read_board` answers."""
    board_picture: bool = False
    """The picture of the board taken when they asked."""
    document: bool = False
    """The document in words and as its JSON text: what `read_document`
    answers."""


NOTHING_WHOLE = Chosen()
"""Nothing goes whole: the board or the document is a line, and the tools
read it."""


@dataclass(frozen=True)
class Carried:
    """What one question carried about the board or the document on screen,
    held for the tools that fetch it: `read_board` and `read_document`.

    The pictures are named, not held: a tool's result names one by its
    sha256, and the tool loop shows it to the model only once it is sure the
    workspace holds it (`briefing.Briefing.pictures`)."""

    board: BoardShown | None = None
    document: DocumentShown | None = None

    @classmethod
    def of(cls, request: Asking) -> Carried:
        """What `request` carried: its board, or its document when no board
        came with it -- the document kit is offered only then
        (`briefing.briefing_for`)."""
        return cls(board=request.board, document=request.document if request.board is None else None)

    def board_text(self) -> str:
        """The board's items, as `read_board` answers with them."""
        assert self.board is not None
        return board.describe_board(self.board.path, self.board.summary)

    def document_text(self) -> str:
        """The document in words and as its JSON text, as `read_document`
        answers with them."""
        assert self.document is not None
        shown = self.document
        return document.describe_document(shown.path, shown.format, shown.text, shown.description)

    def server_tools(self) -> dict[str, tutoring.ServerTool]:
        """The reads this question can answer, by name."""
        tools: dict[str, tutoring.ServerTool] = {}
        if self.board is not None:
            tools["read_board"] = self.read_board
        if self.document is not None:
            tools["read_document"] = self.read_document
        return tools

    def read_board(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_board`: every item on the board as it was when they asked,
        and the picture taken then when it is asked for."""
        shown = self.board
        if shown is None:
            return _refused("No whiteboard was open when they asked.")
        return _with_picture(
            self.board_text(),
            shown.picture,
            bool(tool_input.get("picture")),
            "the whole board",
            "the board was empty",
        )

    def read_document(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        """`read_document`: the document as it was when they asked, in words
        and as its JSON text, and the picture taken then when it is asked
        for."""
        shown = self.document
        if shown is None:
            return _refused("No structured document was open when they asked.")
        return _with_picture(
            self.document_text(),
            shown.picture,
            bool(tool_input.get("picture")),
            "their editor",
            "it could not be drawn",
        )


def chosen(carried: Carried) -> Chosen:
    """THE RULE for what goes with a question whole: a board whose items,
    or a document whose description and text, come to at most
    `MOST_UP_FRONT` characters as its read tool would answer; and the
    picture of a board that holds handwriting (`ONLY_IN_THE_PICTURE`),
    whatever its size, since the picture is all that shows it and costs the
    same however much is drawn. The document's picture, and the picture of
    a board without handwriting, wait for the read tools.

    Only what the question carried decides it, so a model that guesses
    what an answer will need can take its place."""
    shown_board, shown_document = carried.board, carried.document
    items = shown_board.summary.get("items") if shown_board is not None else None
    items = items if isinstance(items, list) else []
    return Chosen(
        board_items=bool(items) and len(carried.board_text()) <= MOST_UP_FRONT,
        board_picture=shown_board is not None
        and shown_board.picture is not None
        and any(isinstance(item, dict) and item.get("type") in ONLY_IN_THE_PICTURE for item in items),
        document=shown_document is not None and len(carried.document_text()) <= MOST_UP_FRONT,
    )


async def up_front(
    view: workspace_kit.TutorView,
    request: Asking,
    folders: Sequence[mounts.Mount] = (),
    starter_metadata: Mapping[str, str] | None = None,
) -> UpFront:
    """THE ONE PLACE THAT DECIDES what goes with a question: where the
    person is (`where`), what `chosen` sends whole of the board or the
    document on screen, then the tutor's other folders (`mounts.listing`).
    Everything else waits for a tool. See the module's docstring."""
    carried = Carried.of(request)
    sending = chosen(carried)
    picture = None
    if sending.board_picture and carried.board is not None and carried.board.picture is not None:
        picture = await owned_picture(view.backend, [view.workspace_id], carried.board.picture)
        sending = replace(sending, board_picture=picture is not None)
    parts = [await where(view, request, starter_metadata, sending)]
    if sending.board_items:
        parts.append(f"[Everything on the board, as read_board gives it.]\n{carried.board_text()}")
    if sending.document:
        parts.append(f"[The document, as read_document gives it.]\n{carried.document_text()}")
    if folders:
        parts.append(await mounts.listing(view, list(folders)))
    return UpFront(text="\n\n".join(part for part in parts if part), images=(picture,) if picture else ())


async def where(
    view: workspace_kit.TutorView,
    request: Asking,
    starter_metadata: Mapping[str, str] | None = None,
    sending: Chosen = NOTHING_WHOLE,
) -> str:
    """Where the person is, in a few lines: their files, the ones on screen
    -- the one in front first -- each with a line about it, and the ones
    open in tabs behind. A starter file whose settings show a markdown file
    above it (`starter_metadata`: its path in the work, to that file's path)
    says that file's path, for the tutor to read. The board's or the
    document's line says what goes with the question whole (`sending`).

    THE CURRENT QUESTION'S ONLY. What a past turn contributes is what was
    said, and what its tools read (`tutor._replayed`)."""
    student = await view.student_files()
    by_entry = {file.entry: file for file in student.files.values()}
    runs = await _runs(view, request)
    lines = ["[Where they are, as they asked. Read what you need with your tools.]"]
    lines.extend(await _files_listed(view, student))

    shown: list[tuple[str, str]] = []
    for one in request.attached:
        file = by_entry.get(one.entry)
        path = one.path or (file.path if file else None) or str(one.entry)
        shown.append((path, await _attached_line(view, one, path, file, runs, starter_metadata or {})))
    if request.board is not None:
        shown.append((request.board.path, _board_line(request.board, sending)))
    elif request.document is not None:
        # A document goes with a question only when no board does: its kit
        # is offered only then (`briefing.briefing_for`).
        shown.append((request.document.path, _document_line(request.document, sending)))
    front = (request.front or "").strip()
    shown.sort(key=lambda one: one[0] != front)
    if shown:
        lines.append("On their screen (read_file reads these as they had them; read_run_output, what their runs printed):")
        lines.extend(line.replace(f"- {path}", f"- {path} (in front)", 1) if path == front else line for path, line in shown)
    else:
        lines.append("Nothing of theirs is open on their screen.")
    on_screen = {path for path, _ in shown}
    behind = [path for path in dict.fromkeys(request.open_behind) if path not in on_screen]
    if behind:
        lines.append("Open in tabs behind those: " + ", ".join(f"{path} (in front)" if path == front else path for path in behind))
    return "\n".join(lines)


async def _files_listed(view: workspace_kit.TutorView, student: Any) -> list[str]:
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
            first = mounts.described(body) if body and not body.lstrip().startswith(("{", "[")) else ""
            if re.search(r"\w", first) and first != "(empty)":
                line += f" -- {first}"
        lines.append(line)
    if len(paths) > MOST_FILES_LISTED:
        lines.append(f"  …and {len(paths) - MOST_FILES_LISTED} more: list_files lists them all.")
    return lines


async def _attached_line(
    view: workspace_kit.TutorView,
    one: Any,
    path: str,
    file: Any,
    runs: Mapping[UUID, Execution],
    starter_metadata: Mapping[str, str],
) -> str:
    """One file on screen, in a line or two: its size, what its editor
    shows of it, and how the latest run its terminal shows ended."""
    view_note = f" -- {one.seen.strip()}" if one.seen and one.seen.strip() else ""
    metadata = starter_metadata.get(one.path or "")
    if metadata is not None:
        view_note = f" (its metadata, shown above it: {metadata}){view_note}"
    content = file.content if file is not None else None
    if content is None:
        line = f"- {path}{view_note}"
    elif content.kind == "text":
        body = await view.text(file)
        count = len(body.splitlines()) if body is not None else 0
        line = f"- {path}, {_count(count, 'line')}{view_note}"
    elif content.mime in tutoring.IMAGE_MIMES:
        line = f"- {path}, a picture ({content.mime}): read_file shows it to you{view_note}"
    else:
        line = f"- {path} ({content.mime}, not text){view_note}"

    terminal_runs = [runs[execution] for execution in one.executions if execution in runs]
    if terminal_runs:
        latest = max(terminal_runs, key=lambda run: run.timestamp)
        outcome = (
            f"raised: {tutoring._last_line(tutoring._outputs(latest.outputs))}"  # pyright: ignore[reportPrivateUsage]
            if not latest.ok
            else "ran without error"
        )
        line += f"\n  its terminal shows {_count(len(terminal_runs), 'run')}; the latest {outcome}"
    return line


def _document_line(shown: DocumentShown, sending: Chosen) -> str:
    """A structured document on screen: what it is and how big, and where
    to read it."""
    said = f"- {shown.path}, {document.brief(shown.format, shown.text, shown.description)}. "
    if sending.document:
        return said + (
            "It is below, in words and as its JSON, as they had it; read_document with picture: true "
            "shows the picture of their editor then."
        )
    return said + (
        "read_document reads it as they had it, in words and as its JSON; with picture: true, "
        "also the picture of their editor then."
    )


def _board_line(shown: BoardShown, sending: Chosen) -> str:
    """A whiteboard on screen: how many items of each kind are on it, and
    where to read them and see it."""
    said = board.brief(shown.summary)
    if said == "empty":
        return f"- {shown.path}, a whiteboard, empty."
    items = (
        "Everything on it is below, as they had it"
        if sending.board_items
        else "read_board reads them as they had them"
    )
    if sending.board_picture:
        picture = "the picture of the board taken when they asked is with this question"
    elif sending.board_items:
        picture = "read_board with picture: true shows the picture of the board then"
    else:
        picture = "with picture: true, also the picture of the board then"
    return f"- {shown.path}, a whiteboard, {said}. {items}; {picture}."


async def _runs(view: workspace_kit.TutorView, request: Asking) -> dict[UUID, Execution]:
    """The runs the question names, by id: only this workspace's."""
    execution_ids = {one for attachment in request.attached for one in attachment.executions}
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


async def owned_picture(backend: Backend, holders: Sequence[UUID], digest: str) -> tutoring.Image | None:
    """A picture one of `holders` holds, fitted for a model -- or nothing."""
    async with backend.database.session() as session:
        for holder in holders:
            if await referenced_by(backend, session, holder, digest):
                break
        else:
            return None
    if not await backend.blobs.holds(digest):
        return None
    return await asyncio.to_thread(tutoring.fitted, f"{digest[:12]}.png", "image/png", await backend.blobs.read(digest))


def _with_picture(text: str, digest: str | None, wanted: bool, of: str, why_none: str) -> dict[str, Any]:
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


def _refused(text: str) -> dict[str, Any]:
    return {"ok": False, "text": text, "images": [], "data": None}


def _count(number: int, noun: str) -> str:
    return f"{number} {noun}{'' if number == 1 else 's'}"
