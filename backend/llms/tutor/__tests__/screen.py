"""Where the person is when they ask (`screen.py`): what a question carries up
front, and the tools that fetch the rest.

A question says where the person is in a few lines -- their files, every file
on their screen with a line about it, the tabs behind -- and nothing of what
is in them, but for small boards and documents, which go whole while they fit
in one shared budget, and the picture of a board with handwriting on it
(`select_up_front`). The tutor fetches the rest with `read_file`: a file, an
image as its picture, and a document or a board on screen as it was when they
asked, with the picture taken then when it asks for that.

Files are made the way a client makes them, through the transactions route,
and read through a question's `TutorView`, as in `workspace_tools.py`.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import time
from typing import Any
from uuid import UUID, uuid4

import pytest
from PIL import Image as Pillow

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.deciders import DecisionError, Judgment
from llms.tutor import board, briefing, prefill, screen
from llms.tutor.__tests__.workspace_tools import BUGGY, _Client, _make_view, _student
from llms.tutor.contract import EditorView, ScreenFile, UserQuery
from llms.tutor.tutor import ChatMessage
from wsfs.backend import get_backend
from wsfs.minted import mint

STEPS = {"id": "shape:s", "type": "steps", "steps": [{"latex": "2x = 4", "check": "✓"}]}
INK = {"id": "shape:i", "type": "ink", "x": 10, "y": 20, "w": 90, "h": 80}
SUMMARY = {"viewport": {"x": 0, "y": 0, "w": 800, "h": 600}, "items": [INK, STEPS, {**INK, "id": "shape:j"}]}


def _png(color: str = "white") -> bytes:
    out = io.BytesIO()
    Pillow.new("RGB", (8, 8), color).save(out, format="PNG")
    return out.getvalue()


def _board(path: str, summary: dict[str, Any], picture: str | None = None, entry: UUID | None = None) -> ScreenFile:
    """A whiteboard on screen, as the browser sends one: its items as JSON."""
    return ScreenFile(
        entry=entry or uuid4(),
        path=path,
        editor=EditorView(kind="board", model_text=json.dumps(summary), picture_sha256=picture),
    )


def _code(entry: UUID, path: str, visible_region: str | None = None, execution_ids: list[UUID] | None = None) -> ScreenFile:
    """A file in the text editor: read at the snapshot, so only what its editor shows."""
    return ScreenFile(
        entry=entry,
        path=path,
        editor=EditorView(kind="code", visible_region=visible_region, execution_ids=execution_ids or []),
    )


def _query(*files: ScreenFile, **more: Any) -> UserQuery:
    return UserQuery(message_id=mint(), text="?", files_on_screen=list(files), **more)


# -- a board ---------------------------------------------------------------------------


def test_a_board_is_said_by_how_many_items_of_each_kind():
    assert board.brief(SUMMARY) == "3 items: 2 ink (handwriting: only the picture shows it), 1 steps"
    assert board.brief({"items": []}) == "empty"
    assert board.brief({}) == "empty"


def test_a_board_is_read_as_its_items_and_its_picture_only_when_asked():
    file = _board("work/algebra.board", SUMMARY, picture="c" * 64)
    contents = screen.ScreenContents.from_query(_query(file))
    items = contents.read(file, picture=False)
    assert items["ok"] and "`work/algebra.board` as it was when they asked" in items["text"]
    assert json.dumps(STEPS, ensure_ascii=False, separators=(",", ":")) in items["text"]
    assert items["images"] == [] and items["data"] is None, "no file has this list, so it names none to be found in"

    with_picture = contents.read(file, picture=True)
    assert with_picture["images"] == ["c" * 64] and "taken when they asked" in with_picture["text"]
    answer = contents.read(_board("blank.board", {"items": []}), picture=True)
    assert answer["images"] == [] and "No picture of it was taken" in answer["text"]


async def test_read_file_gives_a_document_on_screen_as_they_had_it_and_any_other_file_as_a_file(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Two boards and a deck side by side, each by its path or the end of
    it. The boards' files hold the drawing tool's records, which are never
    what is answered. Asked for lines or a version, a deck is a text file."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    deck_text = '{\n  "title": "Cells"\n}\n'
    records = '{"records": "what the drawing tool keeps"}'
    left = _board("left.board", {"items": [STEPS]}, picture="a" * 64, entry=await me.create("left.board", records))
    right = _board("right.board", {"items": [{"id": "shape:n", "type": "note", "text": "Only on the right"}]},
                   entry=await me.create("right.board", records))
    deck = ScreenFile(
        entry=await me.create("cells.cards", deck_text),
        path="cells.cards",
        editor=EditorView(kind="cards", model_text=deck_text, description="Deck: Cells"),
    )
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    contents = screen.ScreenContents.from_query(_query(left, right, deck))

    async def read(**tool_input: Any) -> dict[str, Any]:
        return await screen.read_file(view, contents, tool_input)

    on_right = await read(path="right.board")
    assert "Only on the right" in on_right["text"] and "2x = 4" not in on_right["text"]
    assert (await read(path="./left.board", picture=True))["images"] == ["a" * 64]
    assert "2x = 4" in (await read(path="left.board", start_line=1, end_line=40))["text"], "lines of a board are its items"

    whole = await read(path="/cells.cards")
    assert "As their editor showed it" in whole["text"] and whole["data"] == {"entry": str(deck.entry)}
    assert whole == await read(path="cells.cards", start_line=1), "from the first line is all of it"
    assert (await read(path="cells.cards", start_line=2, end_line=2))["text"].endswith('2\t  "title": "Cells"')
    assert "version 1 of 1" in (await read(path="cells.cards", version=1))["text"]

    assert (await read(path="main.py"))["text"] == (await view.read_file({"path": "main.py"}))["text"]
    assert (await read(path="gone.board"))["ok"] is False
    assert "what the drawing tool keeps" in (await screen.read_file(view, screen.ScreenContents(), {"path": "left.board"}))["text"], (
        "not on screen, so there is only its file"
    )


# -- where they are ----------------------------------------------------------------------


async def test_a_question_says_where_they_are_and_not_what_is_in_their_files(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Their files, each with its size and the first line that says what it
    is; the focused one first, with what its editor shows and how its run
    ended; a document by what it is and how big; and the tabs behind."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    await me.create("notes.md", "# Loops\n\nWhat only reading this file shows.\n")
    await me.create("data.json", '{\n  "a": 1\n}\n')
    deck_text = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?"}]})
    deck = await me.create("cells.cards", deck_text)
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stderr", "text": "Traceback:\nZeroDivisionError: division by zero\n"}],
        ok=False,
    )
    assert answer["rejected"] is False, answer

    query = UserQuery(
        message_id=mint(),
        text="why does it crash?",
        workspace_snapshot_id=snapshot,
        files_on_screen=[
            ScreenFile(
                entry=deck,
                path="cells.cards",
                editor=EditorView(
                    kind="cards", model_text=deck_text, description="Deck: Cells\n1 cards\n\n[0] front: What makes ATP?"
                ),
            ),
            _code(main, "main.py", "cursor on line 4", [run]),
        ],
        focused_path="main.py",
        background_tab_paths=["notes.md", "main.py"],
    )
    description = await screen.describe_screen(_make_view(test_workspace, test_student.id, snapshot), query)

    assert description.splitlines() == [
        "[Where they are, as they asked. Read what you need with your tools.]",
        "The workspace as it was when the student asked: 4 files.",
        f"  cells.cards  ({len(deck_text)} bytes)",
        "  data.json  (13 bytes)",
        f"  main.py  ({len(BUGGY)} bytes) -- def average(xs):",
        "  notes.md  (44 bytes) -- Loops",
        "On their screen (read_file reads these as they had them; read_run_output, what their runs printed):",
        "- main.py (focused), 4 lines -- cursor on line 4",
        "  its terminal shows 1 run; the latest raised: ZeroDivisionError: division by zero",
        f"- cells.cards, a structured document (cards), {len(deck_text)} characters of JSON -- Deck: Cells; 1 cards."
        " read_file reads it; with picture: true, it also shows it.",
        "Open in tabs behind those: notes.md",
    ], description
    assert "What only reading" not in description and "What makes ATP?" not in description
    assert "return sum" not in description


async def test_the_focused_board_comes_first_and_nothing_open_is_said(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    query = _query(
        _code(main, "main.py"),
        _board("algebra.board", SUMMARY),
        workspace_snapshot_id=snapshot,
        focused_path="algebra.board",
    )
    lines = (await screen.describe_screen(view, query)).splitlines()
    assert lines[-2].startswith("- algebra.board (focused), a whiteboard, 3 items: 2 ink"), lines
    assert lines[-1] == "- main.py, 4 lines"

    nothing = await screen.describe_screen(view, _query(workspace_snapshot_id=snapshot))
    assert nothing.splitlines()[-1] == "Nothing of theirs is open on their screen."


@pytest.mark.parametrize(
    "ename, evalue, said",
    [
        ("ZeroDivisionError", "division by zero", "ZeroDivisionError: division by zero"),
        ("ValueError", "two lines:\n  the second", "ValueError: two lines: the second"),
        ("KeyboardInterrupt", "", "KeyboardInterrupt"),
    ],
)
async def test_a_crashed_run_is_said_by_the_errors_name_and_message(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    ename: str,
    evalue: str,
    said: str,
):
    """As the Python kernel reports one: an output of its own, after what was printed."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    traceback = ["Traceback (most recent call last):", '  File "main.py", line 2, in average', f"{ename}: {evalue}"]
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[
            {"output_type": "stream", "name": "stdout", "text": "before it\n"},
            {"output_type": "error", "ename": ename, "evalue": evalue, "traceback": traceback},
        ],
        ok=False,
    )
    assert answer["rejected"] is False, answer
    query = _query(_code(main, "main.py", execution_ids=[run]), workspace_snapshot_id=snapshot)
    lines = (await screen.describe_screen(_make_view(test_workspace, test_student.id, snapshot), query)).splitlines()
    assert lines[-1] == f"  its terminal shows 1 run; the latest raised: {said}"


async def test_every_file_on_screen_is_listed_once_and_a_board_s_run_is_said(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Side-by-side panels each have a line; a file shown twice has one; and
    the runs any file's terminal shows are said of it, a board's included."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stdout", "text": "2.0\n"}],
        ok=True,
    )
    assert answer["rejected"] is False, answer
    graphs = _board("graphs.board", {"items": [STEPS]})
    graphs.editor.execution_ids.append(run)
    query = _query(
        _code(main, "main.py"),
        _board("algebra.board", SUMMARY),
        graphs,
        _code(main, "main.py"),
        workspace_snapshot_id=snapshot,
    )
    lines = (await screen.describe_screen(_make_view(test_workspace, test_student.id, snapshot), query)).splitlines()
    on_screen = lines[next(n for n, line in enumerate(lines) if line.startswith("On their screen")) + 1 :]
    assert on_screen == [
        "- main.py, 4 lines",
        "- algebra.board, a whiteboard, 3 items: 2 ink (handwriting: only the picture shows it), 1 steps."
        " read_file reads it; with picture: true, it also shows it.",
        "- graphs.board, a whiteboard, 1 item: 1 steps."
        " read_file reads it; with picture: true, it also shows it.",
        "  its terminal shows 1 run; the latest ran without error",
    ], on_screen


async def test_up_front_is_where_they_are_and_the_small_files_on_screen_as_read_file_gives_them(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The rule (`prefill.rule_for_text`): a text file on screen goes with
    the question as `read_file` answers it, while it fits, and its line says
    so. A file too large is its line, and nothing of what is in it."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    big = await me.create("big.py", "# A long one\n" + "x = 1\n" * 3_000)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    query = _query(_code(main, "main.py"), _code(big, "big.py"), workspace_snapshot_id=snapshot, focused_path="main.py")
    context = await screen.build_up_front_context(view, query)

    read = await view.read_file({"path": "main.py"})
    assert context.text.endswith(f"[The file main.py, as read_file gives it.]\n{read['text']}"), context.text
    assert "- main.py (focused), 4 lines; its text is below, as read_file gives it" in context.text
    assert "- big.py, 3001 lines\n" in context.text + "\n" and "x = 1" not in context.text
    assert context.images == ()
    record = context.record
    assert (record.outcome, record.rule, record.made, record.asked, record.text_budget) == (
        "rule",
        ("read_file main.py",),
        frozenset({"read_file main.py"}),
        (),
        prefill.MOST_TEXT_UP_FRONT,
    ), "no decider, so nothing was asked about"
    assert record.entries["main.py"] == main and record.entries["big.py"] == big
    assert [(one.entry, one.rule, one.sent) for one in prefill.kept_reads(record)] == [(main, True, True)]


class _Decider:
    """A decider that says yes to the reads whose about-phrase names one of
    `yes`, after `wait` seconds, keeping what it was asked."""

    def __init__(self, *yes: str, wait: float = 0.0, error: Exception | None = None) -> None:
        self.name = "test"
        self.yes = yes
        self.wait = wait
        self.error = error
        self.asked: list[tuple[Any, Any]] = []

    async def judge(self, state: Any, questions: Any) -> Judgment:
        self.asked.append((state, questions))
        await asyncio.sleep(self.wait)
        if self.error is not None:
            raise self.error
        return Judgment(
            probabilities={
                key: 0.9 if any(name in question.instructions for name in self.yes) else 0.05
                for key, question in questions.items()
            },
            model="test-1",
        )


async def _one_of_each(me: Any) -> tuple[UUID, UUID, UserQuery]:
    """A buggy main.py that was run and raised, a notes file in a tab
    behind, and a file not open."""
    main = await me.create("main.py", BUGGY)
    await me.create("notes.md", "# Loops\n\nWhat only reading this file shows.\n")
    await me.create("helpers.py", "def mean(xs):\n    return sum(xs) / max(1, len(xs))\n")
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stderr", "text": "Traceback:\nZeroDivisionError: division by zero\n"}],
        ok=False,
    )
    assert answer["rejected"] is False, answer
    query = UserQuery(
        message_id=mint(),
        text="why does it crash?",
        workspace_snapshot_id=snapshot,
        files_on_screen=[_code(main, "main.py", "cursor on line 4", [run])],
        focused_path="main.py",
        background_tab_paths=["notes.md"],
    )
    return main, snapshot, query


async def test_what_a_decider_says_yes_to_goes_too_and_it_is_shown_what_each_read_is_never_what_is_in_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main, snapshot, query = await _one_of_each(me)
    view = _make_view(test_workspace, test_student.id, snapshot)
    decider = _Decider("notes.md", "latest run of main.py")
    context = await screen.build_up_front_context(
        view, query, settings=prefill.Settings(decider=decider), conversation=[ChatMessage(role="user", text="why does it crash?")]
    )

    [(state, questions)] = decider.asked
    assert state["the student's latest message"] == "why does it crash?"
    assert state["what the tutor already has with the message"] == ["everything in main.py"]
    assert "On their screen" in state["where the student is"]
    assert "The workspace" not in state["where the student is"], "not the listing, with each file's first line"
    asked = [question.instructions for question in questions.values()]
    assert any("what the latest run of main.py printed" in one for one in asked)
    assert any("notes.md" in one and "open in a tab behind" in one for one in asked)
    assert any("helpers.py" in one and "not open" in one for one in asked)
    assert not any("main.py (" in one for one in asked), "the rule already sends main.py"
    assert "What only reading" not in str(state) + str(asked) and "return sum" not in str(state) + str(asked)

    assert "What only reading this file shows." in context.text
    assert "[What main.py's latest run printed, as read_run_output gives it.]" in context.text
    assert "ZeroDivisionError" in context.text
    assert "the latest raised: ZeroDivisionError: division by zero; what it printed is below" in context.text
    assert "Open in tabs behind those: notes.md (below, as read_file gives it)" in context.text
    assert "max(1, len(xs))" not in context.text, "said no to"

    record = context.record
    assert (record.decider, record.model, record.outcome, record.error) == ("test", "test-1", "decided", None)
    assert record.rule == ("read_file main.py",)
    assert set(record.chosen) == {"read_file notes.md", "read_run_output main.py"}
    assert record.probabilities["read_file helpers.py"] == 0.05
    assert record.decision_milliseconds is not None and record.milliseconds >= record.decision_milliseconds

    kept = {(one.entry, one.execution): one for one in prefill.kept_reads(record)}
    [shown] = [one for one in query.files_on_screen if one.path == "main.py"]
    [run] = shown.editor.execution_ids
    assert kept[(main, run)].sent and kept[(main, run)].probability == 0.9, "the run whose output went, by id"
    assert kept[(main, None)].rule and kept[(main, None)].sent
    assert {one.sent for one in kept.values() if one.probability == 0.05} == {False}, "said no to, and kept"


async def test_a_decider_past_the_deadline_or_failing_leaves_the_rule_s_reads_alone(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    _, snapshot, query = await _one_of_each(me)
    view = _make_view(test_workspace, test_student.id, snapshot)

    started = time.monotonic()
    late = await screen.build_up_front_context(
        view, query, settings=prefill.Settings(decider=_Decider("notes.md", wait=5.0), deadline=0.2)
    )
    assert time.monotonic() - started < 2.0, "the question does not wait for a late decider"
    assert late.record.outcome == "late" and late.record.chosen == () and late.record.probabilities == {}
    assert "[The file main.py, as read_file gives it.]" in late.text and "What only reading" not in late.text

    failed = await screen.build_up_front_context(
        view, query, settings=prefill.Settings(decider=_Decider(error=DecisionError("402: no credits")))
    )
    assert (failed.record.outcome, failed.record.error) == ("failed", "402: no credits")
    assert "[The file main.py, as read_file gives it.]" in failed.text

    nothing = UserQuery(message_id=mint(), text="hi", workspace_snapshot_id=snapshot)
    empty_view = _make_view(test_workspace, test_student.id, snapshot)
    quiet = _Decider()
    asked = await screen.build_up_front_context(empty_view, nothing, settings=prefill.Settings(decider=quiet))
    assert asked.record.outcome == "decided" and quiet.asked, "files not open are still worth asking about"


# -- what goes whole -----------------------------------------------------------------


def _notes(count: int, ink: bool = False, picture: str | None = None, path: str = "algebra.board") -> ScreenFile:
    """A board of `count` sticky notes, and a stroke of handwriting if `ink`."""
    notes = [
        {"id": f"shape:n{n}", "type": "note", "x": 0, "y": 220 * n, "w": 200, "h": 200, "text": f"Note {n}: d/dx x^{n} = {n}x^{n - 1}"}
        for n in range(count)
    ]
    summary = {"viewport": {"x": 0, "y": 0, "w": 800, "h": 600}, "items": [*notes, *([INK] if ink else [])]}
    return _board(path, summary, picture)


def _deck(cards: int, picture: str | None = None, path: str = "cells.cards") -> ScreenFile:
    """A deck of `cards` flashcards, as its editor sends it."""
    deck = {"title": "Cells", "cards": [{"id": f"c{n}", "front": f"What does organelle {n} do?", "back": "It works."} for n in range(cards)]}
    description = "Deck: Cells\n" + "\n".join(f"[{n}] front: What does organelle {n} do?" for n in range(cards))
    return ScreenFile(
        entry=uuid4(),
        path=path,
        editor=EditorView(kind="cards", model_text=json.dumps(deck), description=description, picture_sha256=picture),
    )


def _select(*files: ScreenFile, focused_path: str | None = None) -> screen.UpFrontSelection:
    return screen.select_up_front(screen.ScreenContents.from_query(_query(*files, focused_path=focused_path)))


def _size(file: ScreenFile) -> int:
    return len(screen.ScreenContents().text_of(file))


def test_the_rule_sends_a_small_board_or_document_whole_and_the_picture_of_handwriting():
    """Whole when what its read tool answers fits in `MOST_UP_FRONT`
    characters; the board's picture when it holds handwriting, whatever its
    size; and nothing else."""
    small, large = _notes(3), _notes(200)
    assert _size(small) <= screen.MOST_UP_FRONT < _size(large)
    whole = screen.UpFrontSelection(file_paths=("algebra.board",))
    assert _select(small) == whole
    assert _select(_notes(3, picture="f" * 64)) == whole
    assert _select(large) == screen.NOTHING_UP_FRONT

    assert _select(_notes(3, ink=True, picture="f" * 64)) == screen.UpFrontSelection(
        file_paths=("algebra.board",), picture_paths=("algebra.board",)
    )
    assert _select(_notes(200, ink=True, picture="f" * 64)) == screen.UpFrontSelection(picture_paths=("algebra.board",))
    assert _select(_notes(3, ink=True)) == whole  # no picture taken
    assert _select(_notes(0, picture="f" * 64)) == screen.NOTHING_UP_FRONT  # empty

    small_deck, large_deck = _deck(3, "a" * 64), _deck(200)
    assert _size(small_deck) <= screen.MOST_UP_FRONT < _size(large_deck)
    assert _select(small_deck) == screen.UpFrontSelection(file_paths=("cells.cards",))
    assert _select(large_deck) == screen.NOTHING_UP_FRONT

    # A small board and a small deck side by side: both go.
    assert _select(_notes(1), _deck(1)) == screen.UpFrontSelection(file_paths=("algebra.board", "cells.cards"))


def test_the_budget_is_shared_by_everything_on_screen_the_focused_file_first():
    """Two boards that each fit alone, but not together: the focused one
    goes whole and the other is a line, whichever side it is on. A smaller
    one later in screen order still goes, in what is left."""
    left, right = _notes(50, path="left.board"), _notes(50, path="right.board")
    assert _size(left) <= screen.MOST_UP_FRONT < _size(left) + _size(right)

    assert _select(left, right, focused_path="right.board").file_paths == ("right.board",)
    assert _select(left, right, focused_path="left.board").file_paths == ("left.board",)
    # Focused on neither: screen order.
    assert _select(left, right, focused_path="main.py").file_paths == ("left.board",)

    tiny = _deck(1)
    assert _select(left, right, tiny, focused_path="right.board").file_paths == ("right.board", "cells.cards")
    # The focused one too large for the budget leaves all of it to the rest.
    huge = _notes(200, path="huge.board")
    assert _select(left, huge, focused_path="huge.board").file_paths == ("left.board",)


def test_at_most_two_pictures_go_up_front_the_focused_board_s_first():
    boards = [_notes(1, ink=True, picture=f"{n}" * 64, path=f"b{n}.board") for n in range(3)]
    assert screen.MOST_PICTURES_UP_FRONT == 2
    assert _select(*boards).picture_paths == ("b0.board", "b1.board")
    assert _select(*boards, focused_path="b2.board").picture_paths == ("b2.board", "b0.board")
    # A board without handwriting brings none, and takes no place.
    plain = _notes(1, picture="9" * 64, path="plain.board")
    assert _select(plain, boards[1], focused_path="plain.board").picture_paths == ("b1.board",)


async def _stored_picture(me: _Client, client: TestClient, header: tuple[str, str], color: str = "white") -> str:
    """A picture of the board, stored as the browser stores one as the person asks: one of the workspace's loose blobs."""
    data = _png(color)
    digest = hashlib.sha256(data).hexdigest()
    upload_response = await client.put(
        f"{me.at}/assets/{digest}?purpose=board", content=data, headers=[header, ("content-type", "image/png")]
    )
    assert upload_response.json()["rejected"] is False, upload_response.text
    return digest


async def test_a_small_board_goes_with_the_question_as_read_file_answers_and_a_large_one_is_a_line(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    small = _notes(3, picture=digest)
    context = await screen.build_up_front_context(view, _query(small, workspace_snapshot_id=snapshot))
    assert screen.ScreenContents().text_of(small) in context.text
    assert "[The file algebra.board, as read_file gives it.]" in context.text
    assert (
        "- algebra.board, a whiteboard, 3 items: 3 note. It is below, as they had it;"
        " read_file with picture: true also shows it." in context.text
    )
    assert context.images == ()  # no handwriting: the picture waits for read_file

    context = await screen.build_up_front_context(view, _query(_notes(200, picture=digest), workspace_snapshot_id=snapshot))
    assert "shape:n1" not in context.text and "Note 1" not in context.text and context.images == ()
    assert (
        "- algebra.board, a whiteboard, 200 items: 200 note. read_file reads it;"
        " with picture: true, it also shows it." in context.text
    )


async def test_two_small_boards_both_go_whole_and_each_is_named(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    query = _query(
        _notes(2, path="left.board"), _notes(1, path="right.board"), workspace_snapshot_id=snapshot, focused_path="right.board"
    )
    context = await screen.build_up_front_context(view, query)
    right = context.text.index("[The file right.board, as read_file gives it.]")
    left = context.text.index("[The file left.board, as read_file gives it.]")
    assert right < left  # the focused one first
    assert (
        "- right.board (focused), a whiteboard, 1 item: 1 note. It is below, as they had it;"
        " read_file with picture: true also shows it." in context.text
    )


async def test_handwriting_brings_the_picture_of_the_board_with_the_question(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The picture is the only place handwriting can be read, so it goes up
    front -- when the workspace holds it, as a tool's picture must be."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    context = await screen.build_up_front_context(view, _query(_notes(1, ink=True, picture=digest), workspace_snapshot_id=snapshot))
    [picture] = context.images
    assert picture.data == _png() and picture.mime == "image/png"
    assert (
        "- algebra.board, a whiteboard, 2 items: 1 ink (handwriting: only the picture shows it), 1 note."
        " It is below, as they had it, and the picture of it is with this question."
        in context.text
    )
    assert '"type":"ink"' in context.text

    context = await screen.build_up_front_context(view, _query(_notes(200, ink=True, picture=digest), workspace_snapshot_id=snapshot))
    assert len(context.images) == 1 and "shape:n1" not in context.text
    assert "The picture of it is with this question; read_file reads it." in context.text

    # A picture the workspace does not hold is not shown, and not said to be.
    context = await screen.build_up_front_context(view, _query(_notes(1, ink=True, picture="d" * 64), workspace_snapshot_id=snapshot))
    assert context.images == () and "is with this question" not in context.text
    assert "read_file with picture: true also shows it." in context.text


async def test_three_boards_with_handwriting_bring_two_pictures_the_focused_one_first(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    colors = ("white", "black", "red")
    digests = [await _stored_picture(me, test_client, test_student_header, color) for color in colors]
    boards = [_notes(1, ink=True, picture=digest, path=f"{color}.board") for color, digest in zip(colors, digests)]

    context = await screen.build_up_front_context(view, _query(*boards, workspace_snapshot_id=snapshot, focused_path="red.board"))
    assert [image.data for image in context.images] == [_png("red"), _png("white")]
    assert [image.name for image in context.images] == ["red.board, as they asked", "white.board, as they asked"]
    assert context.text.count("the picture of it is with this question") == 2
    assert (
        "- black.board, a whiteboard, 2 items: 1 ink (handwriting: only the picture shows it), 1 note."
        " It is below, as they had it; read_file with picture: true also shows it." in context.text
    )


async def test_a_small_document_goes_with_the_question_as_read_file_answers_and_a_large_one_is_a_line(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    small = _deck(3, picture=digest)
    context = await screen.build_up_front_context(view, _query(small, workspace_snapshot_id=snapshot))
    assert screen.ScreenContents().text_of(small) in context.text
    assert "[The file cells.cards, as read_file gives it.]" in context.text
    assert "It is below, as they had it; read_file with picture: true also shows it." in context.text
    assert context.images == ()  # the editor's picture waits for read_file

    context = await screen.build_up_front_context(view, _query(_deck(200, picture=digest), workspace_snapshot_id=snapshot))
    assert "organelle 1 do" not in context.text and context.images == ()
    assert "- cells.cards, a structured document (cards)," in context.text
    assert "read_file reads it; with picture: true, it also shows it." in context.text


# -- an image file --------------------------------------------------------------------------


async def _picture_in(me: _Client, client: TestClient, header: tuple[str, str], name: str) -> tuple[UUID, str]:
    """An image file, made as a client makes one: its bytes stored first, then the file naming them."""
    data = _png()
    digest = hashlib.sha256(data).hexdigest()
    upload_response = await client.put(f"{me.at}/blobs/{digest}", content=data, headers=[header])
    assert upload_response.json()["rejected"] is False, upload_response.text
    entry = mint()
    version, answer = await me.submit(
        op="create",
        id=str(entry),
        type="file",
        name=name,
        content={"type": "binary", "hash": digest, "size": len(data), "mime": "image/png"},
    )
    assert answer["rejected"] is False, answer
    me.versions[entry] = {
        key: str(version) for key in ("name_version", "parent_version", "deleted_version", "content_version")
    }
    return entry, digest


async def test_an_image_on_screen_is_named_and_read_file_shows_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    entry, digest = await _picture_in(me, test_client, test_student_header, "plot.png")
    snapshot = await me.snapshot()
    view = _make_view(test_workspace, test_student.id, snapshot)

    description = await screen.describe_screen(view, _query(_code(entry, "plot.png"), workspace_snapshot_id=snapshot))
    assert "- plot.png, a picture (image/png): read_file shows it to you" in description

    read_result = await view.read_file({"path": "plot.png"})
    assert read_result["ok"] and read_result["images"] == [digest], read_result
    assert read_result["text"].startswith("plot.png, a picture (image/png,")

    # Shown only when a workspace of the question's holds it.
    [shown] = await briefing.pictures(get_backend(), [test_workspace.id], [digest])
    assert shown["type"] == "image_url" and shown["image_url"]["url"].startswith("data:image/png;base64,")
    assert await briefing.pictures(get_backend(), [uuid4()], [digest]) == []
