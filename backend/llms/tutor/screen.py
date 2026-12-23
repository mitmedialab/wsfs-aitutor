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

NOT WHAT IS IN THEM, unless it is small or a decider guesses the answer
will need it (`prefill.py`). The tutor fetches the rest with tools, when it
needs it, and every one of them answers as the person had it when they asked:
- a file's text: `read_file` (`workspace.py`), which shows an image file as
  the picture it is;
- a document's description in words and its JSON text: `read_document`;
- a board's items: `read_board`;
- the picture of a board or a document's editor taken when they asked:
  either of those two, with `picture: true`;
- what a run printed: `read_run_output`.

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

ONE PLACE DECIDES WHAT GOES UP FRONT: `build_up_front_context`. The rule
(`select_up_front` for boards and documents, `prefill.rule_for_text` for the
text files on screen) always applies; a decider, when the deployment has
one, adds what it guesses the answer will need of everything else the tools
could read (`prefill.candidates`), within a deadline. Every read is made
with the tool the tutor would have called, and goes with the question as
that tool answers; what goes is said to be there, so the tutor does not read
it again. Beside it are the slim picture and the listing of the tutor's
other folders (`mounts.listing`).

The tools that act on a board or a document (`board.py`, `document.py`) are
offered whenever one of that kind is on screen, and so are `read_board` and
`read_document`, whatever went up front.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass, field, replace
from typing import Any, Mapping, Sequence
from uuid import UUID

from sqlmodel import col, select

from wsfs.backend import Backend
from wsfs.main import is_blob_referenced
from wsfs.models import Execution

from . import board, document, mounts, prefill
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
    record: prefill.Record = field(default_factory=lambda: prefill.Record(outcome="rule"))
    """What the prefill did, for `ChatPrefill`."""


@dataclass(frozen=True)
class UpFrontSelection:
    """What goes with a question beside where they are, by path, the focused
    one first: the rest is read with the tools. `select_up_front` decides it
    for boards and documents, `prefill.rule_for_text` for text files, a
    decider for the rest; `build_up_front_context` sends it."""

    whole_paths: tuple[str, ...] = ()
    """Boards whose every item, and documents whose words and JSON text, go
    with the question: what `read_board` or `read_document` answers."""
    picture_paths: tuple[str, ...] = ()
    """Boards and documents whose picture taken when they asked goes with
    the question."""
    file_paths: tuple[str, ...] = ()
    """Files whose text, or picture for an image, goes: what `read_file` answers."""
    run_paths: tuple[str, ...] = ()
    """Files whose latest run's output goes: what `read_run_output` answers."""

    def reads(self, contents: ScreenContents) -> list[prefill.Read]:
        """Each of these as the read its tool would make."""
        def tool_of(path: str) -> prefill.ReadTool:
            file = contents.find(path)
            return "read_board" if file is not None and is_board(file) else "read_document"

        return [
            *(prefill.Read(tool_of(path), path) for path in self.whole_paths),
            *(prefill.Read(tool_of(path), path, picture=True) for path in self.picture_paths),
            *(prefill.Read("read_file", path) for path in self.file_paths),
            *(prefill.Read("read_run_output", path) for path in self.run_paths),
        ]

    @classmethod
    def of(cls, reads: Sequence[prefill.Read]) -> UpFrontSelection:
        """The selection that makes `reads`, in their order."""
        return cls(
            whole_paths=tuple(one.path for one in reads if one.tool in ("read_board", "read_document") and not one.picture),
            picture_paths=tuple(one.path for one in reads if one.picture),
            file_paths=tuple(one.path for one in reads if one.tool == "read_file"),
            run_paths=tuple(one.path for one in reads if one.tool == "read_run_output"),
        )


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
        answer = _add_picture(
            self.text_of(file),
            file.editor.picture_sha256,
            bool(tool_input.get("picture")),
            "their editor",
            "it could not be drawn",
        )
        return {**answer, "data": {"entry": str(file.entry)}}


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

    Only what the question carried decides it. A decider adds to it, never
    takes from it (`prefill.py`)."""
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
    conversation: Sequence[tutoring.ChatMessage] = (),
    settings: prefill.Settings = prefill.RULE_ONLY,
    clock: prefill.Clock = time.monotonic,
) -> UpFrontContext:
    """THE ONE PLACE THAT DECIDES what goes with a question: where the
    person is (`describe_screen`), what the rule sends (`select_up_front`,
    `prefill.rule_for_text`) and what a decider adds (`settings`, within its
    deadline), then the tutor's other folders (`mounts.listing`). The rule's
    reads are made while the decider thinks. Everything else waits for a
    tool. See the module's docstring, and `prefill.py`'s."""
    started = clock()
    contents = ScreenContents.from_query(query)
    student = await view.student_files()
    files = {
        path: (one.content.kind, one.content.mime, one.content.size)
        for path, one in student.files.items()
        if one.content is not None
    }
    text_on_screen = [
        (path, files[path][2])
        for path in dict.fromkeys(
            one.path
            for one in sorted(query.files_on_screen, key=lambda one: one.path != (query.focused_path or "").strip())
            if one.editor.kind == CODE
        )
        if path in files and files[path][0] == "text"
    ]
    rule = replace(select_up_front(contents), file_paths=prefill.rule_for_text(text_on_screen, settings.most_text))
    rule_reads = rule.reads(contents)
    reading_rule = asyncio.create_task(_make_reads(view, contents, rule_reads))

    record = prefill.Record(
        outcome="rule",
        rule=tuple(one.key for one in rule_reads),
        text_budget=settings.most_text,
        entries={path: one.entry for path, one in student.files.items()},
        images=frozenset(path for path, (_, mime, _) in files.items() if mime in tutoring.IMAGE_MIMES),
    )
    chosen: tuple[prefill.Candidate, ...] = ()
    try:
        if settings.decider is not None:
            record = replace(record, decider=settings.decider.name, outcome="nothing to decide")
        sizes = {one.path: len(contents.text_of(one)) for one in (*contents.boards, *contents.documents)}
        candidates = prefill.candidates(
            prefill.Inputs(
                query=query,
                boards=[(one.path, board_summary(one), one.editor.picture_sha256) for one in contents.boards],
                documents=[
                    (
                        one.path,
                        document.brief(one.editor.kind, one.editor.model_text or "", one.editor.description or ""),
                        sizes[one.path],
                        one.editor.picture_sha256,
                    )
                    for one in contents.documents
                ],
                files=files,
                starter_metadata=starter_metadata or {},
                whole=frozenset(rule.whole_paths),
                pictures=frozenset(rule.picture_paths),
                texts=frozenset(rule.file_paths),
            )
        )
        if settings.decider is not None and candidates:
            if any(one.read.tool == "read_run_output" for one in candidates):
                record = replace(record, runs=await _latest_runs_shown(view, query))
            where = await describe_screen(view, query, starter_metadata, listing=False)
            state = prefill.state_for(query.text, conversation, where, [_said(one) for one in rule_reads])
            record = replace(record, asked=tuple(one.read.key for one in candidates))
            asked_at = clock()
            outcome, judgment, error = await prefill.decide(settings.decider, state, candidates, settings.deadline)
            record = replace(
                record,
                outcome=outcome,
                decision_milliseconds=round((clock() - asked_at) * 1000),
                error=error,
            )
            if judgment is not None:
                chosen = prefill.pick(
                    candidates,
                    judgment.probabilities,
                    settings.threshold,
                    most_pictures=max(0, prefill.MOST_PICTURES - len(rule.picture_paths)),
                )
                record = replace(
                    record,
                    model=judgment.model,
                    probabilities=dict(judgment.probabilities),
                    chosen=tuple(one.read.key for one in chosen),
                    cost=judgment.cost,
                )
    except Exception as reason:  # noqa: BLE001 -- the prefill never fails a question
        chosen = ()
        record = replace(record, outcome="failed", error=f"{type(reason).__name__}: {reason}")
    finally:
        made = await reading_rule
    made += await _make_reads(view, contents, [one.read for one in chosen])
    record = replace(
        record,
        made=frozenset(one.read.key for one in made),
        runs={**record.runs, **{one.read.path: one.execution for one in made if one.execution is not None}},
    )

    selection = UpFrontSelection.of([one.read for one in made])
    parts = [await describe_screen(view, query, starter_metadata, selection)]
    images: list[tutoring.Image] = []
    for one in made:
        if one.text:
            parts.append(one.text)
        if one.image is not None:
            images.append(one.image)
    if folders:
        parts.append(await mounts.listing(view, list(folders)))
    record = replace(record, milliseconds=round((clock() - started) * 1000))
    return UpFrontContext(text="\n\n".join(part for part in parts if part), images=tuple(images), record=record)


def _said(read: prefill.Read) -> str:
    """What a read the rule makes gives the tutor, in a phrase, for a decider."""
    if read.picture:
        return f"the picture of {read.path}"
    if read.tool == "read_run_output":
        return f"what the latest run of {read.path} printed"
    if read.tool == "read_file":
        return f"the text of {read.path}"
    return f"everything in {read.path}"


@dataclass(frozen=True)
class Made:
    """One read made up front: the read, what it gave the tutor -- a
    heading and the tool's answer, and its picture -- and, for a run's
    output, which run it was."""

    read: prefill.Read
    text: str
    image: tutoring.Image | None = None
    execution: UUID | None = None


async def _make_reads(
    view: workspace_kit.TutorView, contents: ScreenContents, reads: Sequence[prefill.Read]
) -> list[Made]:
    """Each read that can be made, as the tutor would be given it. One that
    cannot -- a picture that was not taken, a file the asker may no longer
    read -- is left out, and its file's line says to read it."""
    made = await asyncio.gather(*(_make_read(view, contents, one) for one in reads))
    return [one for one in made if one is not None]


async def _make_read(view: workspace_kit.TutorView, contents: ScreenContents, read: prefill.Read) -> Made | None:
    """One read, or None when it could not be made."""
    if read.tool in ("read_board", "read_document"):
        file = contents.find(read.path)
        if file is None:
            return None
        if not read.picture:
            heading = (
                f"[Everything on the board {read.path}, as read_board gives it.]"
                if is_board(file)
                else f"[The document {read.path}, as read_document gives it.]"
            )
            return Made(read, f"{heading}\n{contents.text_of(file)}")
        digest = file.editor.picture_sha256
        image = (
            await load_owned_picture(view.backend, [view.workspace_id], digest, f"{read.path}, as they asked")
            if digest is not None
            else None
        )
        return None if image is None else Made(read, "", image)
    if read.tool == "read_file":
        answer = await view.read_file({"path": read.path})
        if not answer.get("ok"):
            return None
        digests = answer.get("images") or []
        if digests:
            image = await load_owned_picture(view.backend, [view.workspace_id], digests[0], read.path)
            if image is None:
                return None
            return Made(read, f"[{answer['text'].rstrip(':')}. It is with this question, as read_file shows it.]", image)
        return Made(read, f"[The file {read.path}, as read_file gives it.]\n{answer['text']}")
    answer = await view.read_run_output({"path": read.path})
    if not answer.get("ok"):
        return None
    runs = (answer.get("data") or {}).get("execution_ids") or []
    return Made(
        read,
        f"[What {read.path}'s latest run printed, as read_run_output gives it.]\n{answer['text']}",
        execution=UUID(runs[0]) if runs else None,
    )


async def _latest_runs_shown(view: workspace_kit.TutorView, query: UserQuery) -> dict[str, UUID]:
    """For each file on screen whose terminal showed runs, the latest of
    them: the run a decider is asked about when it is asked about what the
    file printed."""
    runs = await _read_runs(view, query)
    latest: dict[str, UUID] = {}
    for file in query.files_on_screen:
        shown = [runs[one] for one in file.editor.execution_ids if one in runs]
        if shown and file.path not in latest:
            latest[file.path] = max(shown, key=lambda run: run.timestamp).id
    return latest


async def describe_screen(
    view: workspace_kit.TutorView,
    query: UserQuery,
    starter_metadata: Mapping[str, str] | None = None,
    selection: UpFrontSelection = NOTHING_UP_FRONT,
    listing: bool = True,
) -> str:
    """Where the person is, in a few lines: their files (not with
    `listing` false, as a decider is shown it), the ones on screen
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
    if listing:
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
            line = await _describe_text_file(view, file, by_entry.get(file.entry), starter_metadata or {}, selection)
        screen_lines.append((file.path, line + _describe_runs(file, runs, selection)))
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
            "Open in tabs behind those: "
            + ", ".join(
                path
                + (" (focused)" if path == focused_path else "")
                + (" (below, as read_file gives it)" if path in selection.file_paths else "")
                for path in behind
            )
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
    selection: UpFrontSelection = NOTHING_UP_FRONT,
) -> str:
    """A file in the text editor, in a line: its size and what its editor
    shows of it, and whether it is below. `stored_file` is the file as the
    snapshot has it."""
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
        below = "; its text is below, as read_file gives it" if file.path in selection.file_paths else ""
        return f"- {file.path}, {_count(count, 'line')}{view_note}{below}"
    if content.mime in tutoring.IMAGE_MIMES:
        if file.path in selection.file_paths:
            return f"- {file.path}, a picture ({content.mime}): it is with this question{view_note}"
        return f"- {file.path}, a picture ({content.mime}): read_file shows it to you{view_note}"
    return f"- {file.path} ({content.mime}, not text){view_note}"


def _describe_runs(
    file: ScreenFile, runs: Mapping[UUID, Execution], selection: UpFrontSelection = NOTHING_UP_FRONT
) -> str:
    """How the latest run a file's terminal shows ended, on a line of its
    own, and whether what it printed is below; nothing for a file with none."""
    terminal_runs = [runs[execution] for execution in file.editor.execution_ids if execution in runs]
    if not terminal_runs:
        return ""
    latest = max(terminal_runs, key=lambda run: run.timestamp)
    outcome = (
        f"raised: {tutoring._last_line(tutoring._outputs(latest.outputs))}"  # pyright: ignore[reportPrivateUsage]
        if not latest.ok
        else "ran without error"
    )
    below = "; what it printed is below" if file.path in selection.run_paths else ""
    return f"\n  its terminal shows {_count(len(terminal_runs), 'run')}; the latest {outcome}{below}"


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
    picture_here = file.path in selection.picture_paths
    if file.path in selection.whole_paths:
        return line + (
            "It is below, in words and as its JSON, as they had it; "
            + (
                "the picture of their editor taken when they asked is with this question."
                if picture_here
                else f"{_read_call('read_document', file, named, picture=True)} shows the picture of their editor then."
            )
        )
    if picture_here:
        return line + (
            "The picture of their editor taken when they asked is with this question; "
            f"{_read_call('read_document', file, named)} reads it as they had it, in words and as its JSON."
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


async def read_sent_again(
    view: workspace_kit.TutorView,
    shown: Sequence[tuple[UUID, str | None, str | None]],
    entry: UUID,
    execution: UUID | None = None,
    picture: bool = False,
) -> dict[str, Any]:
    """What one read that went with a question gave the tutor
    (`ChatPrefillRead`), made again as its tool made it, at the question's
    snapshot (`view`): a file's text or its picture, what one run printed, or
    a board's or a document's picture as the person asked. For the person
    who asked, to see what the tutor was given. Answers as a tool does
    (`ToolAnswer`'s shape).

    `shown` is the question's rows (`ChatAttachment`): each entry in front
    of the person, the editor that showed it, and the picture taken of it.

    A document's text is its file's, so it is read at the snapshot like any
    other, and shown with the picture taken as they asked. A board's file is
    the drawing: the list of items the tutor was given is made from it by
    the editor and not kept, so its picture is shown, and the answer says so."""
    student = await view.student_files()
    path = next((one for one, file in student.files.items() if file.entry == entry), None)
    if path is None:
        return {"ok": False, "text": "That file is not among the files the question was asked with.", "images": [], "data": None}
    if execution is not None:
        async with view.backend.database.session() as session:
            run = (
                await session.exec(
                    select(Execution).where(
                        col(Execution.id) == execution,
                        col(Execution.workspace_id) == view.workspace_id,
                        col(Execution.entry_id) == entry,
                    )
                )
            ).first()
        if run is None:
            return {"ok": False, "text": f"That run of {path} is no longer recorded.", "images": [], "data": None}
        output = workspace_kit._output_text(run.outputs)  # pyright: ignore[reportPrivateUsage]
        outcome = "ran without error" if run.ok else "raised an error"
        return {
            "ok": True,
            "text": f"{path} {outcome}. What it printed:\n{output}" if output else f"{path} {outcome}, and printed nothing.",
            "images": [],
            "data": {"path": path},
        }
    editors = [(editor, taken) for one, editor, taken in shown if one == entry and editor is not None]
    editor = editors[0][0] if editors else None
    if editor not in (None, CODE):
        taken = next((one for _, one in editors if one), None)
        if picture:
            if taken is None:
                return {"ok": False, "text": f"No picture of {path} was taken.", "images": [], "data": None}
            return {"ok": True, "text": f"{path}, as they had it when they asked.", "images": [taken], "data": {"path": path}}
        if editor != BOARD:
            answer = await view.read_file({"path": path})
            return {**answer, "images": [taken] if taken else []}
        return {
            "ok": True,
            "text": (
                f"Everything on {path} went, as a list of its items. That list is not kept"
                + (": this is the picture taken at the same moment." if taken else ", and no picture was taken.")
            ),
            "images": [taken] if taken else [],
            "data": {"path": path},
        }
    return await view.read_file({"path": path})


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
